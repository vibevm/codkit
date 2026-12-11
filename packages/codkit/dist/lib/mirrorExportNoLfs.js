/** @scope spec://codkit/modules/codkit/PROP-007#root */
// History-preserving offline export of a Git repository with all Git LFS
// objects embedded as ordinary Git blobs and all LFS rules stripped from root
// and nested `.gitattributes` files.
//
// Invariants:
//   * Never modifies the source repository and never accesses the network.
//   * Verifies SHA-256 and byte size of every LFS object before embedding it.
//   * Cleans root and nested `.gitattributes` using `cleanGitattributesBytes`,
//     matching `computeHydratedTreeDigest` byte-for-byte.
//   * Performs zero-trust post-export verification (0 LFS pointer blobs across
//     all objects, 0 `filter=lfs` attributes, matching `hydratedTreeDigest` on
//     the verified tag) before atomically moving the exported repo into place.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gitOk, runGit } from './gitx.js';
import { LFS_POINTER_MAX_BYTES, LFS_POINTER_MIN_BYTES, computeHydratedTreeDigest, lfsObjectRootsOf, locateLfsObject, parseLfsPointer, readBlobsBatch, verifyAndHashLfsObject } from './hydratedTree.js';
import { ckError } from './messages.js';
import { rewriteHistoryWithoutLfs } from './mirrorFastStream.js';
import { treeUsesLfs } from './treeIdentity.js';
const DETACHED_HEAD_TEMP_REF = 'refs/codkit-export-no-lfs/head';
const LFS_DISABLED_CONFIG = [
    '-c',
    'filter.lfs.smudge=cat',
    '-c',
    'filter.lfs.clean=cat',
    '-c',
    'filter.lfs.process=',
    '-c',
    'filter.lfs.required=false'
];
/**
 * Create a self-contained, history-preserving LFS-free Git repository at
 * `options.outDir` from a local `options.sourceDir`.
 */
export async function exportNoLfsMirror(options) {
    const sourceDir = resolve(options.sourceDir);
    const outDir = resolve(options.outDir);
    const info = options.onInfo ?? (() => { });
    if (!existsSync(sourceDir)) {
        throw ckError('CONFIG', `source repository does not exist: ${sourceDir}`, 'pass an existing local git repository with --source');
    }
    const validSource = runGit({ args: ['rev-parse', '--git-dir'], cwd: sourceDir });
    if (validSource.status !== 0) {
        throw ckError('CONFIG', `source path is not a git repository: ${sourceDir}`, 'pass a valid local git repository with --source');
    }
    if (sourceDir === outDir) {
        throw ckError('CONFIG', '--out must differ from --source', 'choose a separate output directory for the exported mirror');
    }
    if (existsSync(outDir) && options.force !== true) {
        throw ckError('CONFIG', `output directory already exists: ${outDir}`, 'pass --force to replace it, or choose a fresh --out path');
    }
    const extraLfsDirs = (options.extraLfsDirs ?? []).map((dir) => resolve(dir));
    for (const dir of extraLfsDirs) {
        if (!existsSync(dir)) {
            throw ckError('CONFIG', `extra LFS directory does not exist: ${dir}`, 'check the path passed to --extra-lfs');
        }
    }
    let sourceTagSha = null;
    let sourceTagDigest = null;
    if (options.verifyTag !== undefined) {
        const resolvedTag = runGit({ args: ['rev-parse', '--verify', '--quiet', `refs/tags/${options.verifyTag}^{commit}`], cwd: sourceDir });
        if (resolvedTag.status !== 0) {
            throw ckError('PIN-UNREACHABLE', `tag ${options.verifyTag} does not exist in source repository ${sourceDir}`, 'pass an existing tag name to --verify-tag');
        }
        sourceTagSha = resolvedTag.stdout.trim();
        sourceTagDigest = computeHydratedTreeDigest(sourceDir, sourceTagSha, { extraLfsDirs }).digest;
    }
    // Determine what HEAD points to in the source repository before exporting.
    const headBranch = resolveSourceHeadBranch(sourceDir);
    const headCommit = resolveSourceHeadCommit(sourceDir);
    const outParent = dirname(outDir);
    mkdirSync(outParent, { recursive: true });
    const tmpDir = mkdtempSync(join(outParent, '.codkit-export-no-lfs-'));
    let moved = false;
    try {
        info(`staging LFS-free export from ${sourceDir}`);
        gitOk({ args: ['init', '--quiet', tmpDir], cwd: outParent }, { code: 'INTERNAL', message: 'cannot initialize staging repository' });
        gitOk({ args: ['config', 'core.longpaths', 'true'], cwd: tmpDir }, { code: 'INTERNAL', message: 'cannot set core.longpaths in staging repository' });
        gitOk({ args: ['config', 'core.autocrlf', 'false'], cwd: tmpDir }, { code: 'INTERNAL', message: 'cannot set core.autocrlf in staging repository' });
        // Fetch all local branches and tags into the staging repository using
        // local transport only (never touching the network).
        const refspecs = ['+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*'];
        if (headBranch === null && headCommit !== null) {
            refspecs.push(`+${headCommit}:${DETACHED_HEAD_TEMP_REF}`);
        }
        gitOk({
            args: ['fetch', '--quiet', '--no-tags', sourceDir, ...refspecs],
            cwd: tmpDir,
            localTransportOnly: true
        }, { code: 'INTERNAL', message: `cannot fetch refs from ${sourceDir}` });
        // Step 1: Discover every LFS pointer blob across the entire history.
        const pointerBlobs = scanLfsPointerBlobs(tmpDir);
        const lfsRoots = lfsObjectRootsOf(sourceDir, extraLfsDirs);
        const { ptrBlobToRealBlob, embeddedLfsObjects } = embedLfsObjectsIntoStaging(tmpDir, pointerBlobs, lfsRoots, info);
        // Step 2: Stream `git fast-export --no-data` -> rewrite pointer blobs and
        // `.gitattributes` blobs -> `git fast-import --force --quiet`.
        const rewriteStats = await rewriteHistoryWithoutLfs(tmpDir, ptrBlobToRealBlob);
        info(`rewrote history: ${rewriteStats.rewrittenLfsPointers} LFS pointer reference(s), ` +
            `${rewriteStats.cleanedGitattributesFiles} .gitattributes rewrite(s)`);
        // Step 3: Remove any LFS config, hooks, or `.git/lfs` directory, then
        // check out the working tree with LFS filters disabled and prune old objects.
        stripLfsStateFromRepo(tmpDir);
        checkoutExportedHead(tmpDir, headBranch, headCommit !== null);
        gitOk({ args: ['reflog', 'expire', '--expire=now', '--all'], cwd: tmpDir }, { code: 'INTERNAL', message: 'cannot expire reflogs in exported mirror' });
        gitOk({ args: ['gc', '--prune=now', '--quiet'], cwd: tmpDir }, { code: 'INTERNAL', message: 'cannot pack and prune exported mirror' });
        // Step 4: Zero-trust post-export verification before touching `outDir`.
        const remainingPointers = scanLfsPointerBlobs(tmpDir);
        if (remainingPointers.size > 0) {
            throw ckError('LFS', `exported mirror still contains ${remainingPointers.size} Git LFS pointer blob(s)`, 'every LFS object in the history must be embedded before exporting');
        }
        const exportedHead = runGit({ args: ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], cwd: tmpDir });
        if (exportedHead.status === 0) {
            const headSha = exportedHead.stdout.trim();
            if (treeUsesLfs(tmpDir, headSha)) {
                throw ckError('LFS', 'exported mirror HEAD still declares filter=lfs in .gitattributes');
            }
            assertNoLfsFilterAtHead(tmpDir, headSha);
        }
        let exportedTagSha = null;
        let verifiedDigest = null;
        if (options.verifyTag !== undefined && sourceTagDigest !== null) {
            const resolved = runGit({ args: ['rev-parse', '--verify', '--quiet', `refs/tags/${options.verifyTag}^{commit}`], cwd: tmpDir });
            if (resolved.status !== 0) {
                throw ckError('PIN-UNREACHABLE', `exported mirror lost tag ${options.verifyTag}`);
            }
            exportedTagSha = resolved.stdout.trim();
            const exportedDigest = computeHydratedTreeDigest(tmpDir, exportedTagSha);
            if (exportedDigest.lfsPointerCount !== 0) {
                throw ckError('LFS', `exported tag ${options.verifyTag} still contains ${exportedDigest.lfsPointerCount} LFS pointer(s)`);
            }
            if (exportedDigest.digest !== sourceTagDigest) {
                throw ckError('INTERNAL', `hydratedTreeDigest mismatch on tag ${options.verifyTag}: source=${sourceTagDigest}, exported=${exportedDigest.digest}`, 'refusing to publish an exported mirror whose hydrated tree differs from the source');
            }
            verifiedDigest = exportedDigest.digest;
            info(`verified tag ${options.verifyTag}: ${exportedTagSha.slice(0, 12)} matches hydratedTreeDigest ${verifiedDigest}`);
        }
        // Step 5: Atomically move the verified staging repository into `outDir`.
        if (existsSync(outDir)) {
            rmSync(outDir, { recursive: true, force: true });
        }
        renameSync(tmpDir, outDir);
        moved = true;
        return {
            sourceDir,
            outDir,
            embeddedLfsObjects,
            rewrittenLfsPointers: rewriteStats.rewrittenLfsPointers,
            cleanedGitattributesFiles: rewriteStats.cleanedGitattributesFiles,
            remainingLfsPointers: remainingPointers.size,
            verifyTag: options.verifyTag ?? null,
            sourceTagSha,
            exportedTagSha,
            hydratedTreeDigest: verifiedDigest
        };
    }
    finally {
        if (!moved && existsSync(tmpDir)) {
            rmSync(tmpDir, { recursive: true, force: true });
        }
    }
}
/** Find every Git LFS v1 pointer blob currently reachable or present in `repoDir`. */
function scanLfsPointerBlobs(repoDir) {
    const listing = gitOk({
        args: ['cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
        cwd: repoDir,
        maxBuffer: 256 * 1024 * 1024
    }, { code: 'INTERNAL', message: 'cannot enumerate git objects for LFS pointer scan' });
    const candidateShas = [];
    for (const line of listing.stdout.split('\n')) {
        if (line === '')
            continue;
        const firstSpace = line.indexOf(' ');
        const secondSpace = line.indexOf(' ', firstSpace + 1);
        if (firstSpace < 0 || secondSpace < 0)
            continue;
        const type = line.slice(firstSpace + 1, secondSpace);
        if (type !== 'blob')
            continue;
        const size = Number.parseInt(line.slice(secondSpace + 1), 10);
        if (size >= LFS_POINTER_MIN_BYTES && size < LFS_POINTER_MAX_BYTES) {
            candidateShas.push(line.slice(0, firstSpace));
        }
    }
    const blobs = readBlobsBatch(repoDir, candidateShas);
    const pointers = new Map();
    for (const [sha, bytes] of blobs) {
        const parsed = parseLfsPointer(bytes);
        if (parsed !== null) {
            pointers.set(sha, parsed);
        }
    }
    return pointers;
}
/** Verify every unique referenced LFS object and write it as an ordinary Git blob into `stagingDir`. */
function embedLfsObjectsIntoStaging(stagingDir, pointerBlobs, lfsRoots, info) {
    if (pointerBlobs.size === 0) {
        info('no Git LFS pointer blobs found in history');
        return { ptrBlobToRealBlob: new Map(), embeddedLfsObjects: 0 };
    }
    const uniqueOids = new Map();
    for (const [ptrSha, pointer] of pointerBlobs) {
        const existing = uniqueOids.get(pointer.oid);
        if (existing !== undefined) {
            if (existing.size !== pointer.size) {
                throw ckError('LFS', `conflicting LFS pointer sizes for sha256:${pointer.oid} (${existing.size} vs ${pointer.size})`);
            }
            existing.pointerShas.push(ptrSha);
        }
        else {
            uniqueOids.set(pointer.oid, { size: pointer.size, pointerShas: [ptrSha] });
        }
    }
    const missing = [];
    const verified = [];
    for (const [oid, entry] of uniqueOids) {
        const located = locateLfsObject(oid, lfsRoots);
        if (located === null) {
            missing.push(`sha256:${oid} (${entry.size} bytes)`);
            continue;
        }
        const checked = verifyAndHashLfsObject(located, { oid, size: entry.size });
        if (!checked.ok) {
            throw ckError('LFS', `LFS object sha256:${oid} failed integrity verification: ${checked.reason}`, 're-fetch the corrupted LFS object');
        }
        verified.push({ oid, path: located, expectedGitSha1: checked.blobSha1 });
    }
    if (missing.length > 0) {
        const sample = missing.slice(0, 10).join(', ');
        const extra = missing.length > 10 ? ` (+${missing.length - 10} more)` : '';
        throw ckError('LFS', `missing ${missing.length} local Git LFS object(s): ${sample}${extra}`, 'fetch LFS objects locally or pass their directory via --extra-lfs <dir>');
    }
    info(`embedding ${verified.length} verified Git LFS object(s) (${pointerBlobs.size} pointer blob(s))`);
    const written = gitOk({
        args: ['hash-object', '-w', '--no-filters', '--stdin-paths'],
        cwd: stagingDir,
        input: `${verified.map((item) => item.path).join('\n')}\n`,
        maxBuffer: 64 * 1024 * 1024
    }, { code: 'LFS', message: 'cannot write embedded Git LFS blobs into staging repository' })
        .stdout.trim()
        .split('\n')
        .filter((line) => line !== '');
    if (written.length !== verified.length) {
        throw ckError('INTERNAL', `git hash-object returned ${written.length} blob id(s) for ${verified.length} LFS object(s)`);
    }
    const ptrBlobToRealBlob = new Map();
    for (let index = 0; index < verified.length; index += 1) {
        const item = verified[index];
        const actualSha = written[index].trim();
        if (actualSha !== item.expectedGitSha1) {
            throw ckError('LFS', `git blob hash mismatch while embedding sha256:${item.oid}: expected ${item.expectedGitSha1}, got ${actualSha}`);
        }
        const entry = uniqueOids.get(item.oid);
        if (entry !== undefined) {
            for (const ptrSha of entry.pointerShas) {
                ptrBlobToRealBlob.set(ptrSha, actualSha);
            }
        }
    }
    return { ptrBlobToRealBlob, embeddedLfsObjects: verified.length };
}
function resolveSourceHeadBranch(sourceDir) {
    const sym = runGit({ args: ['symbolic-ref', '--short', '--quiet', 'HEAD'], cwd: sourceDir });
    if (sym.status !== 0) {
        return null;
    }
    const name = sym.stdout.trim();
    return name === '' ? null : name;
}
function resolveSourceHeadCommit(sourceDir) {
    const rev = runGit({ args: ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], cwd: sourceDir });
    if (rev.status !== 0) {
        return null;
    }
    const sha = rev.stdout.trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}
function stripLfsStateFromRepo(repoDir) {
    runGit({ args: ['config', '--remove-section', 'filter.lfs'], cwd: repoDir });
    runGit({ args: ['config', '--remove-section', 'lfs'], cwd: repoDir });
    const gitDir = join(repoDir, '.git');
    rmSync(join(gitDir, 'lfs'), { recursive: true, force: true });
    const hooksDir = join(gitDir, 'hooks');
    if (existsSync(hooksDir)) {
        for (const entry of readdirSync(hooksDir)) {
            const hookPath = join(hooksDir, entry);
            if (entry.endsWith('.sample'))
                continue;
            if (!statSync(hookPath).isFile())
                continue;
            // Remove any git-lfs hook scripts that could interfere in offline clones.
            if (entry === 'post-checkout' || entry === 'post-commit' || entry === 'post-merge' || entry === 'pre-push') {
                rmSync(hookPath, { force: true });
            }
        }
    }
}
function checkoutExportedHead(repoDir, headBranch, hadDetachedHead) {
    if (headBranch !== null) {
        const refCheck = runGit({ args: ['show-ref', '--verify', '--quiet', `refs/heads/${headBranch}`], cwd: repoDir });
        if (refCheck.status === 0) {
            gitOk({ args: [...LFS_DISABLED_CONFIG, 'checkout', '-f', '--quiet', headBranch], cwd: repoDir }, { code: 'INTERNAL', message: `cannot check out exported branch ${headBranch}` });
            return;
        }
    }
    if (hadDetachedHead) {
        const tempRef = runGit({ args: ['rev-parse', '--verify', '--quiet', `${DETACHED_HEAD_TEMP_REF}^{commit}`], cwd: repoDir });
        if (tempRef.status === 0) {
            const sha = tempRef.stdout.trim();
            gitOk({ args: [...LFS_DISABLED_CONFIG, 'checkout', '-f', '--detach', '--quiet', sha], cwd: repoDir }, { code: 'INTERNAL', message: `cannot check out exported commit ${sha}` });
            runGit({ args: ['update-ref', '-d', DETACHED_HEAD_TEMP_REF], cwd: repoDir });
            return;
        }
    }
    // Fallback: check out first branch if any exists.
    const branches = runGit({ args: ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], cwd: repoDir });
    const firstBranch = branches.stdout
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line !== '');
    if (firstBranch !== undefined) {
        gitOk({ args: [...LFS_DISABLED_CONFIG, 'checkout', '-f', '--quiet', firstBranch], cwd: repoDir }, { code: 'INTERNAL', message: `cannot check out exported branch ${firstBranch}` });
    }
}
/** Verify `git check-attr filter` does not resolve to `lfs` for any file at `headSha`. */
function assertNoLfsFilterAtHead(repoDir, headSha) {
    const files = gitOk({ args: ['ls-tree', '-r', '--name-only', '-z', headSha], cwd: repoDir, maxBuffer: 64 * 1024 * 1024 }, { code: 'INTERNAL', message: 'cannot list exported tree for attribute verification' });
    if (files.stdout === '') {
        return;
    }
    const checked = gitOk({
        args: ['check-attr', 'filter', '--stdin', '-z'],
        cwd: repoDir,
        input: files.stdout,
        maxBuffer: 64 * 1024 * 1024
    }, { code: 'INTERNAL', message: 'cannot run git check-attr on exported mirror' });
    const tokens = checked.stdout.split('\0');
    const offenders = [];
    for (let i = 0; i + 2 < tokens.length; i += 3) {
        const path = tokens[i];
        const value = tokens[i + 2];
        if (value === 'lfs') {
            offenders.push(path);
        }
    }
    if (offenders.length > 0) {
        const sample = offenders.slice(0, 5).join(', ');
        throw ckError('LFS', `exported mirror still resolves filter=lfs for ${offenders.length} path(s): ${sample}`, 'check for macros or non-standard attribute rules in .gitattributes');
    }
}
