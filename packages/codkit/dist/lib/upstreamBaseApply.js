/** @scope spec://codkit/modules/codkit/PROP-008#UPSTREAM-BASE-LAYER */
// Fenced scratch-directory patch application and UpstreamBasePlan validation.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readBlobs } from './gitHistory.js';
import { gitOk, runGit } from './gitx.js';
import { ckError } from './messages.js';
import { repoRelativePathProblem } from './pathSafety.js';
import { isValidChildRepoPrefix, ROOT_REPO } from './subrepoMap.js';
const PATCH_APPLY_CHUNK_SIZE = 100;
const SHA40_RE = /^[0-9a-f]{40}$/;
const SAFE_BASE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
/**
 * Apply single-file upstream-base patches against `rawPinSha` inside an
 * isolated `git init --quiet` scratch directory without touching `repoDir`.
 */
export function applyPatchesInScratchDir(repoDir, rawPinSha, patches) {
    const scratch = mkdtempSync(join(tmpdir(), 'codkit-upstream-base-'));
    try {
        // Fence enclosing .git discovery (gitx strips GIT_CEILING_DIRECTORIES).
        gitOk({ args: ['init', '--quiet'], cwd: scratch }, { code: 'INTERNAL', message: 'cannot initialize upstream-base scratch directory' });
        const pinMeta = readPinTargets(repoDir, rawPinSha, patches.map((p) => p.targetPath));
        const oids = [...new Set([...pinMeta.values()].map((entry) => entry.oid))];
        const blobs = oids.length === 0 ? new Map() : readBlobs(repoDir, oids);
        for (const [targetPath, meta] of pinMeta.entries()) {
            const bytes = blobs.get(meta.oid);
            if (bytes === undefined)
                continue;
            const full = join(scratch, ...targetPath.split('/'));
            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, bytes);
        }
        const patchFiles = [];
        const patchDir = join(scratch, '.codkit-patches');
        mkdirSync(patchDir, { recursive: true });
        for (let i = 0; i < patches.length; i += 1) {
            const patch = patches[i];
            if (patch === undefined)
                continue;
            const file = join(patchDir, `${String(i).padStart(5, '0')}.patch`);
            writeFileSync(file, patch.patchBytes);
            patchFiles.push(file);
        }
        for (let start = 0; start < patchFiles.length; start += PATCH_APPLY_CHUNK_SIZE) {
            const chunk = patchFiles.slice(start, start + PATCH_APPLY_CHUNK_SIZE);
            const res = runGit({
                args: ['apply', '--ignore-space-change', '--ignore-whitespace', '--', ...chunk],
                cwd: scratch
            });
            if (res.status !== 0) {
                for (let j = start; j < Math.min(start + PATCH_APPLY_CHUNK_SIZE, patches.length); j += 1) {
                    const single = patches[j];
                    const singleFile = patchFiles[j];
                    if (single === undefined || singleFile === undefined)
                        continue;
                    const check = runGit({
                        args: ['apply', '--check', '--ignore-space-change', '--ignore-whitespace', '--', singleFile],
                        cwd: scratch
                    });
                    if (check.status !== 0) {
                        throw ckError('ARTIFACT-BROKEN', `upstream-base patch ${single.id} (${single.targetPath}) failed to apply: ${check.stderr.trim() || `exit ${check.status}`}`, 'check that the secondary upstream pin matches the primary upstream pin');
                    }
                    gitOk({ args: ['apply', '--ignore-space-change', '--ignore-whitespace', '--', singleFile], cwd: scratch }, { code: 'ARTIFACT-BROKEN', message: `upstream-base patch ${single.id} failed to apply` });
                }
            }
        }
        return patches.map((patch) => {
            const full = join(scratch, ...patch.targetPath.split('/'));
            if (!existsSync(full) || isDeletePatch(patch.patchBytes)) {
                return { path: patch.targetPath, remove: true };
            }
            const bytes = new Uint8Array(readFileSync(full));
            const pinMode = pinMeta.get(patch.targetPath)?.mode ?? '100644';
            return { path: patch.targetPath, mode: resolvePatchedMode(patch.patchBytes, pinMode), bytes };
        });
    }
    finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}
/** Validate plan safety invariants before any Git invocation. */
export function validateUpstreamBasePlan(plan) {
    if (!SAFE_BASE_KEY_RE.test(plan.baseKey) || plan.baseKey.includes('..') || plan.baseKey.endsWith('.')) {
        throw ckError('CONFIG', `invalid upstream-base key "${plan.baseKey}"`);
    }
    if (plan.layerName === '' || /[\r\n\0]/.test(plan.layerName)) {
        throw ckError('CONFIG', 'invalid upstream-base layerName');
    }
    if (plan.authorName === '' || plan.authorEmail === '' || /[\r\n\0<>]/.test(plan.authorName + plan.authorEmail)) {
        throw ckError('CONFIG', 'invalid upstream-base commit author identity');
    }
    for (const ext of plan.externalRepos) {
        if (!isValidChildRepoPrefix(ext.repo))
            throw ckError('CONFIG', `invalid upstream-base external repo "${ext.repo}"`);
        if (!SHA40_RE.test(ext.pinSha))
            throw ckError('CONFIG', `invalid upstream-base external repo pin SHA for ${ext.repo}`);
    }
    for (const spec of plan.repos) {
        if (spec.repo !== ROOT_REPO && !isValidChildRepoPrefix(spec.repo)) {
            throw ckError('CONFIG', `invalid upstream-base repo "${spec.repo}"`);
        }
        const seenTargets = new Set();
        for (const patch of spec.patches) {
            const pathErr = repoRelativePathProblem(patch.targetPath);
            if (pathErr !== null)
                throw ckError('ARTIFACT-BROKEN', `invalid upstream-base patch target "${patch.targetPath}": ${pathErr}`);
            if (seenTargets.has(patch.targetPath)) {
                throw ckError('ARTIFACT-BROKEN', `duplicate upstream-base patch target "${patch.targetPath}" in ${spec.repo} (${patch.id})`);
            }
            seenTargets.add(patch.targetPath);
            assertSingleFilePatch(patch);
        }
        for (const rewrite of spec.fileRewrites ?? []) {
            const pathErr = repoRelativePathProblem(rewrite.targetPath);
            if (pathErr !== null)
                throw ckError('ARTIFACT-BROKEN', `invalid upstream-base rewrite target "${rewrite.targetPath}": ${pathErr}`);
        }
        for (const batch of spec.fileBatches ?? []) {
            for (const entry of batch.files) {
                const pathErr = repoRelativePathProblem(entry.targetPath);
                if (pathErr !== null)
                    throw ckError('ARTIFACT-BROKEN', `invalid upstream-base batch target "${entry.targetPath}": ${pathErr}`);
            }
        }
    }
}
function readPinTargets(repoDir, rawPinSha, targets) {
    const map = new Map();
    const unique = [...new Set(targets)];
    for (let i = 0; i < unique.length; i += 200) {
        const chunk = unique.slice(i, i + 200);
        const listed = runGit({ args: ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', rawPinSha, '--', ...chunk], cwd: repoDir });
        if (listed.status !== 0)
            continue;
        for (const record of listed.stdout.split('\0')) {
            if (record === '')
                continue;
            const tab = record.indexOf('\t');
            if (tab < 0)
                continue;
            const [mode, kind, oid] = record.slice(0, tab).split(' ');
            if (kind === 'blob' && mode !== undefined && oid !== undefined) {
                map.set(record.slice(tab + 1), { mode, oid });
            }
        }
    }
    return map;
}
function isDeletePatch(patchBytes) {
    const text = Buffer.from(patchBytes).toString('utf8');
    return /(?:^|\n)\+\+\+ \/dev\/null(?:\t[^\n]*)?(?:\r?\n|$)/.test(text);
}
function resolvePatchedMode(patchBytes, pinMode) {
    const text = Buffer.from(patchBytes).toString('utf8');
    const explicit = /(?:^|\n)(?:new mode|new file mode) (100644|100755)(?:\r?\n|$)/.exec(text);
    if (explicit?.[1] === '100755' || explicit?.[1] === '100644')
        return explicit[1];
    return pinMode === '100755' ? '100755' : '100644';
}
function assertSingleFilePatch(patch) {
    const text = Buffer.from(patch.patchBytes).toString('utf8');
    const diffHeaders = text.match(/(?:^|\n)diff --git /g);
    if (diffHeaders !== null && diffHeaders.length > 1) {
        throw ckError('ARTIFACT-BROKEN', `upstream-base patch ${patch.id} contains ${diffHeaders.length} diff sections; only single-file patches are supported`);
    }
}
