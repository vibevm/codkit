/** @scope spec://codkit/modules/codkit/PROP-007#root */
// Streaming `git fast-export --no-data` -> `git fast-import` rewriter used by
// `codkit mirror export-no-lfs`. Replaces Git LFS pointer blob SHAs with their
// embedded blob SHAs and rewrites root and nested `.gitattributes` blobs via
// `cleanGitattributesBytes`, while skipping raw `data <N>` payloads verbatim.
import { gitOk, spawnGitStream } from './gitx.js';
import { cleanGitattributesBytes, isGitattributesPath, readBlobsBatch } from './hydratedTree.js';
import { ckError } from './messages.js';
const FILEMODIFY_PATTERN = /^M ([0-7]{6}) ([0-9a-f]{40}) (.+)$/;
const DATA_HEADER_PATTERN = /^data (\d+)$/;
/**
 * Stream `git fast-export --no-data --all --mark-tags --signed-tags=strip --tag-of-filtered-object=rewrite`
 * into `git fast-import --force --quiet`, replacing every LFS pointer blob SHA
 * with its embedded blob SHA and rewriting every `.gitattributes` blob via
 * `cleanGitattributesBytes`.
 */
export async function rewriteHistoryWithoutLfs(stagingDir, ptrBlobToRealBlob) {
    const exporter = spawnGitStream({
        args: ['fast-export', '--no-data', '--all', '--mark-tags', '--signed-tags=strip', '--tag-of-filtered-object=rewrite'],
        cwd: stagingDir
    });
    const importer = spawnGitStream({
        args: ['fast-import', '--force', '--quiet'],
        cwd: stagingDir
    });
    let exportStderr = '';
    let importStderr = '';
    exporter.stderr.on('data', (chunk) => {
        exportStderr += chunk.toString('utf8');
    });
    importer.stderr.on('data', (chunk) => {
        importStderr += chunk.toString('utf8');
    });
    const cleanedAttrBlobCache = new Map();
    let rewrittenLfsPointers = 0;
    let cleanedGitattributesFiles = 0;
    const cleanAttrBlob = (origSha) => {
        const cached = cleanedAttrBlobCache.get(origSha);
        if (cached !== undefined) {
            return cached;
        }
        const raw = readBlobsBatch(stagingDir, [origSha]).get(origSha);
        if (raw === undefined) {
            cleanedAttrBlobCache.set(origSha, origSha);
            return origSha;
        }
        const cleaned = cleanGitattributesBytes(raw);
        if (!cleaned.changed) {
            cleanedAttrBlobCache.set(origSha, origSha);
            return origSha;
        }
        const hashed = gitOk({
            args: ['hash-object', '-w', '--no-filters', '--stdin'],
            cwd: stagingDir,
            input: cleaned.bytes
        }, { code: 'INTERNAL', message: `cannot write cleaned .gitattributes blob for ${origSha}` }).stdout.trim();
        cleanedAttrBlobCache.set(origSha, hashed);
        return hashed;
    };
    const rewriteLine = (line) => {
        const match = FILEMODIFY_PATTERN.exec(line);
        if (match === null) {
            return line;
        }
        const mode = match[1];
        const sha = match[2];
        const rawPath = match[3];
        const unquoted = unquoteGitFastExportPath(rawPath);
        const realLfsBlob = ptrBlobToRealBlob.get(sha);
        if (realLfsBlob !== undefined) {
            rewrittenLfsPointers += 1;
            return `M ${mode} ${realLfsBlob} ${rawPath}`;
        }
        if (isGitattributesPath(unquoted)) {
            const cleanedSha = cleanAttrBlob(sha);
            if (cleanedSha !== sha) {
                cleanedGitattributesFiles += 1;
                return `M ${mode} ${cleanedSha} ${rawPath}`;
            }
        }
        return line;
    };
    const writeChunk = (buf) => new Promise((resolveWrite, rejectWrite) => {
        if (importer.stdin.write(buf)) {
            resolveWrite();
        }
        else {
            const onDrain = () => {
                importer.stdin.off('error', onError);
                resolveWrite();
            };
            const onError = (err) => {
                importer.stdin.off('drain', onDrain);
                rejectWrite(err);
            };
            importer.stdin.once('drain', onDrain);
            importer.stdin.once('error', onError);
        }
    });
    const exportExit = new Promise((resolveExit, rejectExit) => {
        exporter.once('error', rejectExit);
        exporter.once('close', (code) => resolveExit(code ?? 1));
    });
    const importExit = new Promise((resolveExit, rejectExit) => {
        importer.once('error', rejectExit);
        importer.once('close', (code) => resolveExit(code ?? 1));
    });
    let pending = Buffer.alloc(0);
    let remainingDataBytes = 0;
    try {
        for await (const rawChunk of exporter.stdout) {
            const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
            const buf = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
            pending = Buffer.alloc(0);
            let offset = 0;
            const outParts = [];
            while (offset < buf.length) {
                if (remainingDataBytes > 0) {
                    const take = Math.min(remainingDataBytes, buf.length - offset);
                    outParts.push(buf.subarray(offset, offset + take));
                    offset += take;
                    remainingDataBytes -= take;
                    continue;
                }
                const nl = buf.indexOf(0x0a, offset);
                if (nl === -1) {
                    pending = Buffer.from(buf.subarray(offset));
                    offset = buf.length;
                    break;
                }
                const lineText = buf.subarray(offset, nl).toString('latin1');
                offset = nl + 1;
                const dataMatch = DATA_HEADER_PATTERN.exec(lineText);
                if (dataMatch !== null && dataMatch[1] !== undefined) {
                    remainingDataBytes = Number.parseInt(dataMatch[1], 10);
                    outParts.push(Buffer.from(`${lineText}\n`, 'latin1'));
                    continue;
                }
                const rewritten = rewriteLine(lineText);
                outParts.push(Buffer.from(`${rewritten}\n`, 'latin1'));
            }
            if (outParts.length > 0) {
                await writeChunk(Buffer.concat(outParts));
            }
        }
        if (pending.length > 0) {
            if (remainingDataBytes > 0) {
                await writeChunk(pending);
            }
            else {
                const rewritten = rewriteLine(pending.toString('latin1'));
                await writeChunk(Buffer.from(rewritten, 'latin1'));
            }
        }
        importer.stdin.end();
    }
    catch (error) {
        exporter.kill();
        importer.kill();
        throw error;
    }
    const [exportCode, importCode] = await Promise.all([exportExit, importExit]);
    if (exportCode !== 0) {
        throw ckError('INTERNAL', `git fast-export failed (${exportCode}): ${exportStderr.trim()}`);
    }
    if (importCode !== 0) {
        throw ckError('INTERNAL', `git fast-import failed (${importCode}): ${importStderr.trim()}`);
    }
    return { rewrittenLfsPointers, cleanedGitattributesFiles };
}
/** Decode a git fast-export path (unquoted or C-quoted with octal escapes). */
export function unquoteGitFastExportPath(rawPath) {
    if (!rawPath.startsWith('"') || !rawPath.endsWith('"')) {
        return rawPath;
    }
    const inner = rawPath.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < inner.length; i += 1) {
        const ch = inner[i];
        if (ch !== '\\' || i + 1 >= inner.length) {
            bytes.push(inner.charCodeAt(i));
            continue;
        }
        const next = inner[i + 1];
        if (next >= '0' && next <= '7' && i + 3 < inner.length) {
            const oct = inner.slice(i + 1, i + 4);
            if (/^[0-7]{3}$/.test(oct)) {
                bytes.push(Number.parseInt(oct, 8));
                i += 3;
                continue;
            }
        }
        i += 1;
        switch (next) {
            case 'n':
                bytes.push(0x0a);
                break;
            case 'r':
                bytes.push(0x0d);
                break;
            case 't':
                bytes.push(0x09);
                break;
            case '\\':
                bytes.push(0x5c);
                break;
            case '"':
                bytes.push(0x22);
                break;
            default:
                bytes.push(next.charCodeAt(0));
        }
    }
    return Buffer.from(bytes).toString('utf8');
}
