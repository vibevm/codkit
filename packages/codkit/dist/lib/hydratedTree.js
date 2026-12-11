/** @scope spec://codkit/modules/codkit/PROP-008#root */
// Hydrated tree digest: a cryptographic commitment to the effective content of
// an upstream pin tree across both canonical (LFS-bearing) repositories and
// history-preserving no-LFS mirrors (PROP-008 ##ID-CHECK-PIN).
//
// Two trees produce the same `v1:<sha256>` digest if and only if every tracked
// entry has the same mode, type, path and effective blob content, where:
//   * a Git LFS pointer blob (< 1024 bytes starting with the LFS spec header)
//     contributes the Git blob SHA-1 of its verified real LFS payload;
//   * any `.gitattributes` file (root or nested) contributes the Git blob SHA-1
//     of its content after removing `filter=lfs`, `diff=lfs`, and `merge=lfs`
//     attributes (and dropping lines left with no attributes).
//
// On a no-LFS mirror, `git ls-tree -r -z --long` already carries the final
// blob SHA-1 for every non-tiny file, so verification reads zero binary blobs
// and completes in tens of milliseconds.
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gitOk, runGit, runGitBytes } from './gitx.js';
import { ckError } from './messages.js';
export const HYDRATED_DIGEST_VERSION = 'v1';
export const HYDRATED_DIGEST_PREFIX = `${HYDRATED_DIGEST_VERSION}:`;
export const HYDRATED_DIGEST_PATTERN = /^v1:[0-9a-f]{64}$/;
/** Byte-size bounds of a valid Git LFS v1 pointer file (header + sha256 oid + size). */
export const LFS_POINTER_MIN_BYTES = 115;
export const LFS_POINTER_MAX_BYTES = 1024;
export const LFS_POINTER_HEADER = 'version https://git-lfs.github.com/spec/v1';
const HASH_CHUNK_BYTES = 1024 * 1024;
const OID_PATTERN = /^oid sha256:([0-9a-f]{64})$/;
const SIZE_PATTERN = /^size (\d+)$/;
/** True when a repository-relative POSIX path names a root or nested `.gitattributes` file. */
export function isGitattributesPath(repoPath) {
    const normalized = repoPath.replaceAll('\\', '/');
    return normalized === '.gitattributes' || normalized.endsWith('/.gitattributes');
}
/**
 * Remove `filter=lfs`, `diff=lfs`, and `merge=lfs` attributes from `.gitattributes`
 * bytes while preserving non-LFS attributes (such as `-text` or `* text=auto`).
 * Lines whose only attributes were LFS attributes are dropped. Idempotent.
 */
export function cleanGitattributesBytes(raw) {
    const text = Buffer.from(raw).toString('latin1');
    if (!text.includes('filter=lfs') && !text.includes('diff=lfs') && !text.includes('merge=lfs')) {
        return { bytes: raw, changed: false };
    }
    const lines = splitLinesKeepEnds(text);
    const out = [];
    let changed = false;
    for (const line of lines) {
        if (!line.includes('filter=lfs') && !line.includes('diff=lfs') && !line.includes('merge=lfs')) {
            out.push(line);
            continue;
        }
        const cleaned = line.replace(/[ \t]+(?:filter|diff|merge)=lfs\b/g, '');
        if (cleaned !== line) {
            changed = true;
        }
        const tokens = cleaned
            .trim()
            .split(/\s+/)
            .filter((token) => token !== '');
        if (tokens.length >= 2) {
            out.push(cleaned);
        }
        else {
            changed = true;
        }
    }
    if (!changed) {
        return { bytes: raw, changed: false };
    }
    return { bytes: Buffer.from(out.join(''), 'latin1'), changed: true };
}
/** Parse a Git LFS pointer blob, or return null for ordinary content. */
export function parseLfsPointer(raw) {
    if (raw.length === 0 || raw.length >= LFS_POINTER_MAX_BYTES) {
        return null;
    }
    const text = Buffer.from(raw).toString('utf8');
    const lines = text.split(/\r?\n/);
    if (lines[0] !== LFS_POINTER_HEADER) {
        return null;
    }
    let oid = null;
    let size = null;
    for (let index = 1; index < lines.length; index += 1) {
        const line = lines[index]?.trim() ?? '';
        if (line === '')
            continue;
        const oidMatch = OID_PATTERN.exec(line);
        if (oidMatch !== null && oidMatch[1] !== undefined) {
            oid = oidMatch[1];
            continue;
        }
        const sizeMatch = SIZE_PATTERN.exec(line);
        if (sizeMatch !== null && sizeMatch[1] !== undefined) {
            size = Number.parseInt(sizeMatch[1], 10);
        }
    }
    if (oid === null || size === null || !Number.isSafeInteger(size) || size < 0) {
        return null;
    }
    return { oid, size };
}
/** Git blob SHA-1 (`sha1("blob <len>\0" + bytes)`), matching `git hash-object`. */
export function gitBlobSha1(bytes) {
    return createHash('sha1').update(`blob ${bytes.length}\0`, 'utf8').update(bytes).digest('hex');
}
/**
 * Stream one local Git LFS object file, verify its SHA-256 and byte length
 * against its pointer, and compute its Git blob SHA-1 in a single pass.
 */
export function verifyAndHashLfsObject(filePath, pointer) {
    let stats;
    try {
        stats = statSync(filePath);
    }
    catch {
        return { ok: false, reason: 'is missing' };
    }
    if (!stats.isFile()) {
        return { ok: false, reason: 'is not a regular file' };
    }
    if (stats.size !== pointer.size) {
        return { ok: false, reason: `has size ${stats.size}, expected ${pointer.size}` };
    }
    const sha256 = createHash('sha256');
    const sha1 = createHash('sha1').update(`blob ${stats.size}\0`, 'utf8');
    const buffer = Buffer.alloc(Math.min(HASH_CHUNK_BYTES, Math.max(stats.size, 1)));
    const handle = openSync(filePath, 'r');
    try {
        let offset = 0;
        while (offset < stats.size) {
            const read = readSync(handle, buffer, 0, Math.min(buffer.length, stats.size - offset), offset);
            if (read === 0)
                break;
            const slice = buffer.subarray(0, read);
            sha256.update(slice);
            sha1.update(slice);
            offset += read;
        }
        if (offset !== stats.size) {
            return { ok: false, reason: `truncated at ${offset} of ${stats.size} bytes` };
        }
    }
    finally {
        closeSync(handle);
    }
    const actualSha256 = sha256.digest('hex');
    if (actualSha256 !== pointer.oid) {
        return { ok: false, reason: `has sha256 ${actualSha256}, expected ${pointer.oid}` };
    }
    return { ok: true, blobSha1: sha1.digest('hex') };
}
/** Candidate `<lfs-objects-root>` directories for a git repository plus optional extras. */
export function lfsObjectRootsOf(treeDir, extraLfsDirs = []) {
    const roots = [];
    const common = runGit({ args: ['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd: treeDir });
    if (common.status === 0 && common.stdout.trim() !== '') {
        roots.push(join(common.stdout.trim(), 'lfs', 'objects'));
    }
    for (const extra of extraLfsDirs) {
        if (extra !== '' && !roots.includes(extra)) {
            roots.push(extra);
        }
    }
    return roots;
}
/** Find the on-disk path of an LFS object `oid` across candidate object roots, or null. */
export function locateLfsObject(oid, roots) {
    const prefixA = oid.slice(0, 2);
    const prefixB = oid.slice(2, 4);
    for (const root of roots) {
        const direct = join(root, prefixA, prefixB, oid);
        if (existsSync(direct)) {
            return direct;
        }
        const nested = join(root, 'objects', prefixA, prefixB, oid);
        if (existsSync(nested)) {
            return nested;
        }
    }
    return null;
}
/**
 * Compute the deterministic `v1:<sha256>` hydrated tree digest of `commitSha` in
 * `treeDir`. Fails with `CK-E-LFS` if any LFS pointer in the tree lacks a
 * verified local object in `.git/lfs/objects` or `extraLfsDirs`.
 */
export function computeHydratedTreeDigest(treeDir, commitSha, options = {}) {
    const listed = runGitBytes({
        args: ['ls-tree', '-r', '-z', '--long', commitSha],
        cwd: treeDir,
        maxBuffer: 128 * 1024 * 1024
    });
    if (listed.status !== 0) {
        throw ckError('PIN-UNREACHABLE', `cannot list tree entries of ${commitSha} in ${treeDir}: ${listed.stderr.trim() || 'git ls-tree failed'}`, 'verify that the commit exists in the fork tree');
    }
    const entries = parseLsTreeLongZ(listed.stdout);
    entries.sort((left, right) => Buffer.from(left.path, 'utf8').compare(Buffer.from(right.path, 'utf8')));
    // Batch-read only blobs that can be either `.gitattributes` or LFS pointers (< 1024 bytes).
    const blobsToRead = new Set();
    for (const entry of entries) {
        if (entry.type !== 'blob')
            continue;
        if (isGitattributesPath(entry.path) ||
            (entry.size !== null && entry.size >= LFS_POINTER_MIN_BYTES && entry.size < LFS_POINTER_MAX_BYTES)) {
            blobsToRead.add(entry.oid);
        }
    }
    const blobBytes = readBlobsBatch(treeDir, [...blobsToRead]);
    const lfsRoots = lfsObjectRootsOf(treeDir, options.extraLfsDirs);
    const lfsBlobCache = new Map();
    const gitattributesCache = new Map();
    const lfsProblems = [];
    let lfsPointerCount = 0;
    let normalizedGitattributesCount = 0;
    const treeHash = createHash('sha256');
    for (const entry of entries) {
        let effectiveOid = entry.oid;
        if (entry.type === 'blob') {
            if (isGitattributesPath(entry.path)) {
                let cached = gitattributesCache.get(entry.oid);
                if (cached === undefined) {
                    const raw = blobBytes.get(entry.oid) ?? readSingleBlob(treeDir, entry.oid);
                    const cleaned = cleanGitattributesBytes(raw);
                    cached = {
                        oid: cleaned.changed ? gitBlobSha1(cleaned.bytes) : entry.oid,
                        changed: cleaned.changed
                    };
                    gitattributesCache.set(entry.oid, cached);
                }
                effectiveOid = cached.oid;
                if (cached.changed) {
                    normalizedGitattributesCount += 1;
                }
            }
            else if (entry.size !== null && entry.size >= LFS_POINTER_MIN_BYTES && entry.size < LFS_POINTER_MAX_BYTES) {
                const raw = blobBytes.get(entry.oid);
                const pointer = raw === undefined ? null : parseLfsPointer(raw);
                if (pointer !== null) {
                    lfsPointerCount += 1;
                    const cached = lfsBlobCache.get(pointer.oid);
                    if (cached !== undefined) {
                        effectiveOid = cached;
                    }
                    else {
                        const location = locateLfsObject(pointer.oid, lfsRoots);
                        if (location === null) {
                            lfsProblems.push(`${entry.path}: missing local LFS object sha256:${pointer.oid}`);
                        }
                        else {
                            const verified = verifyAndHashLfsObject(location, pointer);
                            if (!verified.ok) {
                                lfsProblems.push(`${entry.path}: LFS object sha256:${pointer.oid} ${verified.reason}`);
                            }
                            else {
                                lfsBlobCache.set(pointer.oid, verified.blobSha1);
                                effectiveOid = verified.blobSha1;
                            }
                        }
                    }
                }
            }
        }
        treeHash.update(`${entry.mode} ${entry.type} ${effectiveOid}\t${entry.path}\n`, 'utf8');
    }
    if (lfsProblems.length > 0) {
        const sample = lfsProblems.slice(0, 5).join('; ');
        const extra = lfsProblems.length > 5 ? ` (and ${lfsProblems.length - 5} more)` : '';
        throw ckError('LFS', `cannot compute hydrated tree digest for ${commitSha}: ${lfsProblems.length} LFS object(s) missing or invalid: ${sample}${extra}`, `ensure all LFS objects for ${commitSha} are present locally (git -C ${treeDir} lfs fetch origin ${commitSha}) or pass --extra-lfs <dir>`);
    }
    return {
        digest: `${HYDRATED_DIGEST_PREFIX}${treeHash.digest('hex')}`,
        entryCount: entries.length,
        lfsPointerCount,
        normalizedGitattributesCount
    };
}
/** Batch-read blobs from a git repository via `git cat-file --batch`. */
export function readBlobsBatch(treeDir, oids) {
    const result = new Map();
    if (oids.length === 0) {
        return result;
    }
    const input = `${oids.join('\n')}\n`;
    const batch = runGitBytes({
        args: ['cat-file', '--batch'],
        cwd: treeDir,
        input,
        maxBuffer: 256 * 1024 * 1024
    });
    if (batch.status !== 0) {
        throw ckError('NOT-A-REPO', `git cat-file --batch failed in ${treeDir}: ${batch.stderr.trim() || 'unknown error'}`, 'check that the repository object database is healthy');
    }
    const buf = Buffer.from(batch.stdout.buffer, batch.stdout.byteOffset, batch.stdout.byteLength);
    let pos = 0;
    while (pos < buf.length) {
        const nl = buf.indexOf(0x0a, pos);
        if (nl === -1)
            break;
        const header = buf.subarray(pos, nl).toString('utf8');
        pos = nl + 1;
        const parts = header.split(' ');
        const oid = parts[0];
        const typeOrMissing = parts[1];
        if (oid === undefined || typeOrMissing === 'missing') {
            continue;
        }
        const size = Number.parseInt(parts[2] ?? '0', 10);
        if (Number.isNaN(size) || size < 0) {
            break;
        }
        const body = new Uint8Array(buf.subarray(pos, pos + size));
        pos += size + 1; // trailing LF
        if (typeOrMissing === 'blob') {
            result.set(oid, body);
        }
    }
    return result;
}
function readSingleBlob(treeDir, oid) {
    const res = gitOk({ args: ['cat-file', 'blob', oid], cwd: treeDir, maxBuffer: 64 * 1024 * 1024 }, { code: 'NOT-A-REPO', message: `cannot read blob ${oid} in ${treeDir}` });
    return Buffer.from(res.stdout, 'latin1');
}
function parseLsTreeLongZ(bytes) {
    const entries = [];
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let start = 0;
    while (start < buf.length) {
        const nul = buf.indexOf(0x00, start);
        const end = nul === -1 ? buf.length : nul;
        if (end > start) {
            const record = buf.subarray(start, end);
            const tab = record.indexOf(0x09);
            if (tab !== -1) {
                const meta = record.subarray(0, tab).toString('utf8').trim();
                const path = record.subarray(tab + 1).toString('utf8');
                const parts = meta.split(/\s+/);
                const mode = parts[0];
                const type = parts[1];
                const oid = parts[2];
                const sizeRaw = parts[3];
                if (mode !== undefined && type !== undefined && oid !== undefined) {
                    const size = sizeRaw === undefined || sizeRaw === '-' ? null : Number.parseInt(sizeRaw, 10);
                    entries.push({ mode, type, oid, size: size !== null && Number.isNaN(size) ? null : size, path });
                }
            }
        }
        if (nul === -1)
            break;
        start = nul + 1;
    }
    return entries;
}
function splitLinesKeepEnds(text) {
    const lines = [];
    let start = 0;
    for (let index = 0; index < text.length; index += 1) {
        if (text.charCodeAt(index) === 0x0a) {
            lines.push(text.slice(start, index + 1));
            start = index + 1;
        }
    }
    if (start < text.length) {
        lines.push(text.slice(start));
    }
    return lines;
}
