/** @scope spec://codkit/modules/codkit/PROP-008#root */
// Multi-repository branch building, deepest-first checkout, TreeMark recording,
// and fast-path verification for nested DEPS child repositories.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyUnified } from './applyUnified.js';
import { encodeUtf8 } from './bytes.js';
import { readBlobs, readTreeEntries, writeHistory } from './gitHistory.js';
import { runGit } from './gitx.js';
import { renderOverlayTarget } from './layers/overlay.js';
import { expandRemovedTargets } from './layers/removed.js';
import { resourceSourcePath } from './layers/resource.js';
import { ckError, isCkError } from './messages.js';
import { pinKey } from './pinIdentity.js';
import { activeChildRepos, deepestFirstRepos, enclosingRepoChain, immediateParentRepo, normalizePatchedRepos, repoPrefixFromRelPath, repoRelPath, ROOT_REPO, routeTargetPath } from './subrepoMap.js';
import { resolveChildPinSha, resolveGitDir, tryResolveChildPinSha } from './subrepoPin.js';
import { revParse, symbolicHead, TREE_MARK_SCHEMA_VERSION, writeTreeMark } from './treeCache.js';
import { COMMIT_AUTHOR_EMAIL, COMMIT_AUTHOR_NAME } from './treeCommits.js';
import { restoreDeltaBytes } from './workTreeBytes.js';
/**
 * Collect all child repos involved in this plan (declared `patchedRepos`, any
 * `# repo:` patch headers, plus intermediate parent repos along nested gitlink
 * chains). Returns `[]` for single-repo projects.
 */
export function collectPlanChildRepos(treeDir, type, plan, extraChildRepos = []) {
    const patchRepos = plan
        .filter((item) => item.kind === 'patch')
        .map((item) => item.patch.header.repo)
        .filter((repo) => repo !== ROOT_REPO);
    const initial = activeChildRepos(type, [...patchRepos, ...extraChildRepos]);
    if (initial.length === 0) {
        return [];
    }
    const expanded = new Set(initial);
    for (const repo of initial) {
        for (const ancestorRel of enclosingRepoChain(treeDir, repoRelPath(repo))) {
            if (ancestorRel !== '') {
                expanded.add(repoPrefixFromRelPath(ancestorRel));
            }
        }
    }
    return deepestFirstRepos([...expanded]);
}
/** Build deterministic commit histories for every touched child repo (deepest-first). */
export function buildSubrepoBranches(options) {
    const childRepos = collectPlanChildRepos(options.treeDir, options.type, options.plan, options.extraChildRepos);
    if (childRepos.length === 0) {
        return { rootArtifacts: options.plan, children: [], rootGitlinkUpdates: [], subrepoTips: {}, markSubrepos: {} };
    }
    const allRepos = normalizePatchedRepos(childRepos);
    const byRepo = new Map();
    for (const repo of allRepos)
        byRepo.set(repo, []);
    for (const artifact of options.plan) {
        const routed = routeTargetPath(options.treeDir, artifact.target, allRepos);
        byRepo.get(routed.repo)?.push(artifact);
    }
    const builtByRepo = new Map();
    const children = [];
    const subrepoTips = {};
    const markSubrepos = {};
    for (const repo of childRepos) {
        const rel = repoRelPath(repo);
        const childDir = join(options.treeDir, ...rel.split('/'));
        if (resolveGitDir(childDir) === null) {
            throw ckError('PIN-UNREACHABLE', `sub-repository ${repo} is not hydrated at ${childDir}`, 'run gclient sync (or clone the nested sub-repository) before running codkit load');
        }
        const childPinSha = resolveChildPinSha(options.treeDir, options.localPinSha, rel, options.effectiveChildBaseShas);
        if (revParse(childDir, childPinSha) === null) {
            throw ckError('PIN-UNREACHABLE', `sub-repository ${repo} does not contain pinned commit ${childPinSha.slice(0, 8)}`, 'run gclient sync to fetch the pinned commit for this sub-repository');
        }
        const artifacts = byRepo.get(repo) ?? [];
        const pinEntries = readTreeEntries(childDir, childPinSha);
        const pinBlobs = readBlobs(childDir, artifacts.flatMap((artifact) => {
            if (artifact.kind === 'resource' || artifact.kind === 'removed' || (artifact.kind === 'patch' && artifact.patch.isAddFile)) {
                return [];
            }
            const inner = stripPrefix(artifact.target, rel);
            const entry = pinEntries.get(inner);
            return entry === undefined ? [] : [entry.oid];
        }));
        const existingPaths = new Set([...pinEntries].filter(([, entry]) => entry.mode !== '040000').map(([path]) => path));
        const commits = [];
        const prunedTargets = [];
        const deltaInnerTargets = [];
        for (const artifact of artifacts) {
            const inner = stripPrefix(artifact.target, rel);
            if (artifact.kind === 'removed') {
                const mappedEntry = { ...artifact.entry, target: inner };
                const pruned = expandRemovedTargets([mappedEntry], existingPaths);
                if (pruned.length === 0) {
                    throw ckError('ARTIFACT-BROKEN', `${artifact.id}: materialized removal target ${artifact.target} matched no file at pin ${pinKey(options.config.pin)}`, 'remove the stale entry from delta/removed.json or update its target path', artifact.artifactPath);
                }
                commits.push({
                    message: options.commitMessage(artifact),
                    changes: pruned.map((path) => ({ path, remove: true }))
                });
                for (const path of pruned) {
                    existingPaths.delete(path);
                    prunedTargets.push(`${rel}/${path}`);
                }
                continue;
            }
            const bytes = materializeChildArtifact(artifact, childDir, childPinSha, inner, options.patchesDir, options.config, options.context, pinEntries, pinBlobs);
            commits.push({
                message: options.commitMessage(artifact),
                changes: [{ path: inner, mode: pinEntries.get(inner)?.mode ?? '100644', bytes }]
            });
            existingPaths.add(inner);
            deltaInnerTargets.push(inner);
        }
        // Cascade gitlink updates for any immediate nested sub-children built earlier (never external excluded repos).
        const subGitlinkUpdates = children
            .filter((sub) => !options.externalRepos?.has(sub.repo) && immediateParentRepo(sub.repo, allRepos) === repo && sub.tipSha !== sub.pinSha)
            .map((sub) => ({ path: stripPrefix(sub.rel, rel), repo: sub.repo, oid: sub.tipSha }))
            .filter((update) => pinEntries.get(update.path)?.mode === '160000')
            .sort((left, right) => Buffer.from(left.path, 'utf8').compare(Buffer.from(right.path, 'utf8')));
        if (subGitlinkUpdates.length > 0) {
            commits.push(gitlinkUpdateCommit(subGitlinkUpdates, options.config, options.patchSetCommit));
        }
        const shas = writeHistory({
            treeDir: childDir,
            parent: childPinSha,
            dateIso: options.pinDateIso,
            authorName: COMMIT_AUTHOR_NAME,
            authorEmail: COMMIT_AUTHOR_EMAIL,
            commits
        });
        const tipSha = shas.at(-1) ?? childPinSha;
        if (options.verbose) {
            options.out.diag(`  subrepo ${repo}: ${commits.length} commit(s) -> ${tipSha.slice(0, 8)}`);
        }
        const built = {
            repo,
            rel,
            dir: childDir,
            pinSha: childPinSha,
            tipSha,
            artifacts,
            deltaInnerTargets,
            prunedTargets
        };
        builtByRepo.set(repo, built);
        children.push(built);
        subrepoTips[repo] = tipSha;
        markSubrepos[repo] = { pinSha: childPinSha, branchTip: tipSha };
    }
    const rootGitlinkUpdates = children
        .filter((child) => !options.externalRepos?.has(child.repo) && immediateParentRepo(child.repo, allRepos) === ROOT_REPO && child.tipSha !== child.pinSha)
        .map((child) => ({ path: child.rel, repo: child.repo, oid: child.tipSha }))
        .sort((left, right) => Buffer.from(left.path, 'utf8').compare(Buffer.from(right.path, 'utf8')));
    return {
        rootArtifacts: byRepo.get(ROOT_REPO) ?? [],
        children,
        rootGitlinkUpdates,
        subrepoTips,
        markSubrepos
    };
}
/** Deterministic commit updating modified child `160000` gitlinks (never carries `Change-Id:`). */
export function gitlinkUpdateCommit(updates, config, patchSetCommit) {
    const changes = updates.map((update) => ({ path: update.path, mode: '160000', oid: update.oid }));
    const lines = [
        'codkit: update subrepo gitlinks',
        '',
        ...updates.map((update) => `Codkit-Subrepo: ${update.repo}@${update.oid}`),
        `Codkit-Patchset-Commit: ${patchSetCommit}`,
        `Codkit-Upstream-Pin: ${pinKey(config.pin)}@${config.pin.sha}`
    ];
    return { message: lines.join('\n'), changes };
}
/**
 * Update ref, move worktree, restore exact delta bytes, and write TreeMark for
 * each built child repo (deepest-first) BEFORE `src`'s worktree moves.
 */
export function checkoutBuiltSubrepos(options) {
    const changedPaths = [];
    const restoredBytes = [];
    for (const child of options.children) {
        options.updateRef(child.dir, options.branch, child.tipSha);
        const moved = options.moveWorkTree(child.dir, options.branch, true);
        for (const path of moved)
            changedPaths.push(`${child.rel}/${path}`);
        const restored = restoreDeltaBytes(child.dir, child.deltaInnerTargets);
        for (const path of restored)
            restoredBytes.push(`${child.rel}/${path}`);
        writeTreeMark(child.dir, {
            codkitTreeMark: TREE_MARK_SCHEMA_VERSION,
            pinSha: child.pinSha,
            deltaFingerprint: options.deltaFingerprint,
            branchTip: child.tipSha,
            patchSetCommit: options.patchSetCommit
        }, (text) => options.out.warn(text, 'MARK-RO'));
    }
    return { changedPaths, restoredBytes };
}
/** Verify dry-run applicability for a child-repo artifact without writing anything. */
export function dryRunChildArtifact(options) {
    const rel = repoRelPath(options.repo);
    const childDir = join(options.treeDir, ...rel.split('/'));
    if (resolveGitDir(childDir) === null) {
        throw ckError('ARTIFACT-BROKEN', `${options.artifact.artifactPath}: sub-repository ${options.repo} is not hydrated`, 'run gclient sync');
    }
    const childPinSha = resolveChildPinSha(options.treeDir, options.localPinSha, rel, options.effectiveChildBaseShas);
    const inner = stripPrefix(options.artifact.target, rel);
    if (options.artifact.kind === 'removed') {
        const entries = readTreeEntries(childDir, childPinSha);
        const files = [...entries].filter(([, entry]) => entry.mode !== '040000').map(([path]) => path);
        if (expandRemovedTargets([{ ...options.artifact.entry, target: inner }], files).length === 0) {
            throw ckError('ARTIFACT-BROKEN', `${options.artifact.id}: materialized removal target ${options.artifact.target} matched no file at pin ${pinKey(options.config.pin)}`, 'remove the stale entry from delta/removed.json or update its target path', options.artifact.artifactPath);
        }
        return;
    }
    const overrideBytes = options.readBaseBytes?.(inner);
    const entries = readTreeEntries(childDir, childPinSha);
    const entry = entries.get(inner);
    const blobs = overrideBytes !== undefined && overrideBytes !== null
        ? new Map([[entry?.oid ?? 'override', overrideBytes]])
        : entry === undefined
            ? new Map()
            : readBlobs(childDir, [entry.oid]);
    const effectiveEntries = overrideBytes !== undefined && overrideBytes !== null && entry === undefined
        ? new Map([...entries, [inner, { mode: '100644', oid: 'override' }]])
        : entries;
    materializeChildArtifact(options.artifact, childDir, childPinSha, inner, options.patchesDir, options.config, options.context, effectiveEntries, blobs);
}
/** Build fast-path verification entries for all active child repos (`load` & `status`). */
export function buildSubrepoFastPathChecks(treeDir, localPinSha, branch, mark, childRepos, effectiveChildBaseShas) {
    if (childRepos.length === 0) {
        return [];
    }
    const ref = `refs/heads/${branch}`;
    return childRepos.map((repo) => {
        const rel = repoRelPath(repo);
        const childDir = join(treeDir, ...rel.split('/'));
        const recorded = mark?.subrepos?.[repo];
        if (mark === null || recorded === undefined) {
            return { repo, ok: false, reason: `sub-repository ${repo} has no recorded apply mark; reload needed` };
        }
        if (resolveGitDir(childDir) === null) {
            return { repo, ok: false, reason: `sub-repository ${repo} is not hydrated at ${childDir}` };
        }
        const currentPin = tryResolveChildPinSha(treeDir, localPinSha, rel, effectiveChildBaseShas);
        if (currentPin === null || currentPin !== recorded.pinSha) {
            return { repo, ok: false, reason: `sub-repository ${repo} upstream pin changed; reload needed` };
        }
        const actualTip = revParse(childDir, ref);
        if (actualTip === null || actualTip !== recorded.branchTip) {
            return { repo, ok: false, reason: `sub-repository ${repo} branch ${branch} moved or is missing` };
        }
        const head = symbolicHead(childDir);
        if (head !== ref) {
            return { repo, ok: false, reason: `sub-repository ${repo} HEAD is not on ${branch}` };
        }
        return { repo, ok: true, reason: '' };
    });
}
/** Restore exact delta bytes across both `src` and every patched child repo (fast path). */
export function restoreMultiRepoDeltaBytes(treeDir, targets, patchedRepos) {
    const grouped = new Map();
    for (const target of targets) {
        const routed = routeTargetPath(treeDir, target, patchedRepos);
        const bucket = grouped.get(routed.repo) ?? { dir: routed.repoDir, rel: routed.repoRelPath, inner: [] };
        bucket.inner.push(routed.innerPath);
        grouped.set(routed.repo, bucket);
    }
    const restored = [];
    for (const bucket of grouped.values()) {
        for (const path of restoreDeltaBytes(bucket.dir, bucket.inner)) {
            restored.push(bucket.rel === '' ? path : `${bucket.rel}/${path}`);
        }
    }
    return restored;
}
function materializeChildArtifact(artifact, childDir, childPinSha, innerPath, patchesDir, config, context, pinEntries, pinBlobs) {
    if (artifact.kind === 'resource') {
        if (!pinEntries.has(innerPath)) {
            throw ckError('ARTIFACT-BROKEN', `${artifact.artifactPath}: ${artifact.target} does not exist at sub-repo pin ${childPinSha.slice(0, 8)}`, 'update delta/resources/map.json or hydrate the sub-repository pin', artifact.artifactPath);
        }
        return readFileSync(resourceSourcePath(patchesDir, artifact.entry));
    }
    const pinBytes = pinBlobs.get(pinEntries.get(innerPath)?.oid ?? '');
    if (artifact.kind === 'overlay') {
        return renderOverlayTarget(artifact.overlays, childDir, childPinSha, context, pinBytes).bytes;
    }
    let base = new Uint8Array(0);
    if (!artifact.patch.isAddFile) {
        if (pinBytes === undefined) {
            const shown = runGit({ args: ['show', `${childPinSha}:${innerPath}`], cwd: childDir });
            if (shown.status !== 0) {
                throw ckError('ARTIFACT-BROKEN', `${artifact.artifactPath}: ${artifact.target} does not exist at pin ${pinKey(config.pin)}`, 'regenerate the patch against the current pin with codkit save, or resolve it in an upgrade cycle', artifact.artifactPath);
            }
            base = encodeUtf8(shown.stdout);
        }
        else {
            base = pinBytes;
        }
    }
    try {
        return applyUnified(base, artifact.patch);
    }
    catch (error) {
        if (isCkError(error)) {
            throw ckError('ARTIFACT-BROKEN', `${artifact.artifactPath}: ${error.message}`, error.hint, artifact.artifactPath, error.line);
        }
        throw error;
    }
}
function stripPrefix(target, rel) {
    const prefix = `${rel}/`;
    return target.startsWith(prefix) ? target.slice(prefix.length) : target;
}
