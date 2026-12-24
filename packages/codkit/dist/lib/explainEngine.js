/** @scope spec://codkit/modules/codkit/PROP-007#root */
// `codkit explain <upstream-path>`: list every layer touching a path in
// application order and attribute line ranges via offline `git blame --porcelain`
// over the loaded generated branch.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadConventions } from './conventionsFile.js';
import { runGit } from './gitx.js';
import { loadPatches } from './inventory.js';
import { loadOverlays } from './layers/overlay.js';
import { listOwnFiles, ownSourceRoot } from './ownCopy.js';
import { loadRemoved } from './layers/removed.js';
import { loadResourceMap, RESOURCE_MAP_PATH } from './layers/resource.js';
import { loadRules } from './layers/rule.js';
import { ckError } from './messages.js';
import { ownedRootsOf } from './ownedRoots.js';
import { repoRelativePathProblem } from './pathSafety.js';
import { activeChildRepos, discoverEnclosingChildRepo, ROOT_REPO, routeTargetPath } from './subrepoMap.js';
import { resolveGitDir, tryResolveChildPinSha } from './subrepoPin.js';
import { resolveTreePin } from './treeIdentity.js';
import { gitPathExistsAtRef, readGitBlobBytes, resolveEffectivePinContext } from './upstreamBase.js';
export function explainUpstreamPath(options) {
    const problem = repoRelativePathProblem(options.targetPath);
    if (problem !== null) {
        throw ckError('CONFIG', `invalid target path "${options.targetPath}": ${problem}`, 'pass a repository-relative POSIX path');
    }
    const targetPath = options.targetPath;
    const conventions = loadConventions(options.type, options.patchesDir);
    const layers = [];
    // 1. Removed files
    const removed = loadRemoved(options.patchesDir).entries;
    for (const entry of removed) {
        if ((entry.kind === 'file' || entry.kind === 'directory') &&
            (entry.target === targetPath || (entry.kind === 'directory' && targetPath.startsWith(`${entry.target}/`)))) {
            layers.push({
                layer: 'removed',
                artifact: 'delta/removed.json',
                id: entry.id,
                detail: entry.reason
            });
        }
    }
    // 2. Patches and entry-module grafts
    const patches = loadPatches(options.patchesDir, conventions);
    for (const entry of patches) {
        if (entry.patch.targetPath === targetPath) {
            layers.push({
                layer: entry.patch.header.layer,
                artifact: entry.artifact,
                id: entry.patch.header.id,
                detail: `${entry.patch.header.type}: ${entry.patch.header.reason}`
            });
        }
    }
    // 3. Rewrite rules
    const rules = loadRules(options.patchesDir);
    for (const rule of rules) {
        if (rule.target === targetPath) {
            layers.push({
                layer: 'rewrite-rule',
                artifact: rule.artifactPath,
                id: rule.id,
                detail: `${rule.reason} (${rule.expectedMatches} match(es))`
            });
        }
    }
    // 4. Config overlays
    const overlays = loadOverlays(options.patchesDir, options.type);
    for (const overlay of overlays) {
        if (overlay.target === targetPath) {
            layers.push({
                layer: 'config-overlay',
                artifact: overlay.artifactPath,
                id: overlay.id,
                detail: `${overlay.operations.length} operation(s)`
            });
        }
    }
    // 5. Resource replacements
    const resources = loadResourceMap(options.patchesDir)?.entries ?? [];
    for (const resource of resources) {
        if (resource.target === targetPath) {
            layers.push({
                layer: 'resource-file',
                artifact: RESOURCE_MAP_PATH,
                id: resource.id,
                detail: `${resource.source}: ${resource.reason}`
            });
        }
    }
    // 6. Own code files
    const ownRootDir = ownSourceRoot(options.patchesDir);
    const ownFiles = existsSync(ownRootDir) ? listOwnFiles(ownRootDir, { refuseSymlinks: true }) : [];
    const ownedRoots = ownedRootsOf(options.type, options.config.typeConfig);
    for (const root of ownedRoots) {
        if (root.role === 'own' && targetPath.startsWith(`${root.path}/`)) {
            const rel = targetPath.slice(root.path.length + 1);
            if (ownFiles.includes(rel)) {
                layers.push({
                    layer: 'own',
                    artifact: `delta/own/${rel}`,
                    detail: `materialized into ${root.path}`
                });
            }
        }
    }
    // 7. Type-supplied layers (upstream-base patches, shadow overrides, etc.)
    if (options.type.layers.explainPath !== undefined) {
        const extra = options.type.layers.explainPath({
            path: targetPath,
            ownFiles,
            ownRoot: options.config.typeConfig.ownRoot,
            treeDir: options.treeDir,
            readGitFile: readGitBlobBytes,
            gitPathExists: gitPathExistsAtRef
        });
        layers.push(...extra);
    }
    const localRootPin = options.treeDir !== null && existsSync(options.treeDir)
        ? (resolveTreePin(options.treeDir, options.config)?.localSha ?? options.config.pin.sha)
        : options.config.pin.sha;
    const pinCtx = options.treeDir !== null && existsSync(options.treeDir)
        ? resolveEffectivePinContext(options.treeDir, localRootPin, options.type)
        : null;
    const patchRepos = patches.map((entry) => entry.patch.header.repo).filter((repo) => repo !== ROOT_REPO);
    const knownChildRepos = activeChildRepos(options.type, [...patchRepos, ...(pinCtx?.extraChildRepos ?? [])]);
    const routed = options.treeDir === null
        ? routeTargetPath('', targetPath, knownChildRepos)
        : (() => {
            const matched = routeTargetPath(options.treeDir, targetPath, knownChildRepos);
            if (matched.isChild)
                return matched;
            if (options.type.layout.protectNestedGitRepos === true) {
                return discoverEnclosingChildRepo(options.treeDir, targetPath) ?? matched;
            }
            return matched;
        })();
    const rawRepoPinSha = options.treeDir === null || !existsSync(options.treeDir)
        ? null
        : routed.isChild
            ? tryResolveChildPinSha(options.treeDir, localRootPin, routed.repoRelPath, pinCtx?.state.externalPins)
            : localRootPin;
    const effectiveRepoBaseSha = options.treeDir === null || !existsSync(options.treeDir)
        ? null
        : routed.isChild
            ? tryResolveChildPinSha(options.treeDir, localRootPin, routed.repoRelPath, pinCtx?.effectiveChildPins)
            : (pinCtx?.effectiveRootPin ?? localRootPin);
    const repoPinSha = rawRepoPinSha ?? effectiveRepoBaseSha;
    const artifactLayerById = new Map();
    for (const entry of patches)
        artifactLayerById.set(entry.patch.header.id, entry.patch.header.layer);
    for (const rule of rules)
        artifactLayerById.set(rule.id, 'rewrite-rule');
    for (const overlay of overlays)
        artifactLayerById.set(overlay.id, 'config-overlay');
    for (const resource of resources)
        artifactLayerById.set(resource.id, 'resource-file');
    for (const entry of removed)
        artifactLayerById.set(entry.id, 'removed');
    if (options.noBlame === true) {
        return {
            path: targetPath,
            repo: routed.repo,
            repoPinSha,
            layers,
            blameAvailable: false,
            blameReason: 'skipped by --no-blame',
            blameRanges: []
        };
    }
    if (options.treeDir === null || !existsSync(options.treeDir)) {
        return {
            path: targetPath,
            repo: routed.repo,
            repoPinSha,
            layers,
            blameAvailable: false,
            blameReason: 'fork tree is not available',
            blameRanges: []
        };
    }
    if (routed.isChild && resolveGitDir(routed.repoDir) === null) {
        return {
            path: targetPath,
            repo: routed.repo,
            repoPinSha,
            layers,
            blameAvailable: false,
            blameReason: `sub-repository ${routed.repo} is not hydrated`,
            blameRanges: []
        };
    }
    const blame = computeBlameRanges(routed.repoDir, rawRepoPinSha ?? options.config.pin.sha, effectiveRepoBaseSha ?? rawRepoPinSha ?? options.config.pin.sha, routed.innerPath, artifactLayerById);
    return {
        path: targetPath,
        repo: routed.repo,
        repoPinSha,
        layers,
        blameAvailable: blame.available,
        blameReason: blame.reason,
        blameRanges: blame.ranges
    };
}
function computeBlameRanges(treeDir, rawPinSha, effectiveBaseSha, targetPath, artifactLayerById) {
    const headCheck = runGit({ args: ['rev-parse', '--verify', 'HEAD^{commit}'], cwd: treeDir });
    if (headCheck.status !== 0) {
        return { available: false, reason: 'fork tree has no HEAD commit', ranges: [] };
    }
    const inHead = runGit({ args: ['cat-file', '-e', `HEAD:${targetPath}`], cwd: treeDir });
    if (inHead.status !== 0) {
        const onDisk = existsSync(join(treeDir, ...targetPath.split('/')));
        return {
            available: false,
            reason: onDisk ? 'file exists untracked in the worktree (not committed on HEAD)' : 'file is absent from fork tree HEAD',
            ranges: []
        };
    }
    const baseLayerCommits = new Set();
    if (effectiveBaseSha !== rawPinSha) {
        const baseWalk = runGit({ args: ['rev-list', `${rawPinSha}..${effectiveBaseSha}`], cwd: treeDir });
        if (baseWalk.status === 0) {
            for (const sha of baseWalk.stdout.split('\n')) {
                if (sha !== '')
                    baseLayerCommits.add(sha);
            }
        }
    }
    const generatedCommits = new Map();
    const abovePin = runGit({
        args: [
            'log',
            '--format=%H%x00%s%x00%(trailers:key=Codkit-Artifact,valueonly=true,separator=,)%x00%(trailers:key=Codkit-Upstream-Layer,valueonly=true,separator=,)',
            `${rawPinSha}..HEAD`
        ],
        cwd: treeDir
    });
    if (abovePin.status === 0) {
        for (const line of abovePin.stdout.split('\n')) {
            const parts = line.split('\0');
            const sha = parts[0] ?? '';
            const subject = parts[1] ?? '';
            const artifactIds = (parts[2] ?? '').trim();
            const upstreamLayer = (parts[3] ?? '').trim();
            if (sha === '')
                continue;
            let layer;
            if (upstreamLayer !== '' || baseLayerCommits.has(sha)) {
                layer = 'upstream-layer';
            }
            else {
                const firstId = artifactIds.split(',')[0]?.trim() ?? '';
                layer = (firstId !== '' ? artifactLayerById.get(firstId) : undefined) ?? classifyGeneratedSubject(subject);
            }
            generatedCommits.set(sha, { layer, summary: subject });
        }
    }
    const isAncestor = runGit({ args: ['merge-base', '--is-ancestor', rawPinSha, 'HEAD'], cwd: treeDir }).status === 0;
    const blameRev = isAncestor ? `${rawPinSha}..HEAD` : 'HEAD';
    const blameResult = runGit({
        args: ['blame', '--porcelain', blameRev, '--', targetPath],
        cwd: treeDir
    });
    if (blameResult.status !== 0) {
        return {
            available: false,
            reason: `git blame failed: ${blameResult.stderr.trim() || `exit ${blameResult.status}`}`,
            ranges: []
        };
    }
    const summaries = new Map();
    const lineCommits = [];
    const lines = blameResult.stdout.split('\n');
    let currentCommit = '';
    for (const raw of lines) {
        const header = /^([0-9a-f]{40}) \d+ (\d+)(?: \d+)?$/.exec(raw);
        if (header !== null) {
            currentCommit = header[1] ?? '';
            const finalLine = Number.parseInt(header[2] ?? '0', 10);
            if (currentCommit !== '' && finalLine > 0) {
                lineCommits.push({ line: finalLine, commit: currentCommit });
            }
            continue;
        }
        if (raw.startsWith('summary ') && currentCommit !== '') {
            summaries.set(currentCommit, raw.slice('summary '.length));
        }
    }
    const ranges = [];
    for (const entry of lineCommits) {
        const gen = generatedCommits.get(entry.commit);
        const layer = gen?.layer ?? 'upstream';
        const summary = gen?.summary ?? summaries.get(entry.commit) ?? '';
        const prev = ranges[ranges.length - 1];
        if (prev !== undefined && prev.commit === entry.commit && prev.endLine + 1 === entry.line) {
            ranges[ranges.length - 1] = { ...prev, endLine: entry.line };
        }
        else {
            ranges.push({ startLine: entry.line, endLine: entry.line, commit: entry.commit, layer, summary });
        }
    }
    return { available: true, reason: null, ranges };
}
function classifyGeneratedSubject(subject) {
    if (subject.startsWith('codkit(patch):') || subject.startsWith('codkit: patch '))
        return 'patch';
    if (subject.startsWith('codkit(entry-module):'))
        return 'entry-module';
    if (subject.startsWith('codkit(rule):') || subject.startsWith('codkit(rewrite-rule):'))
        return 'rewrite-rule';
    if (subject.startsWith('codkit(overlay):') || subject.startsWith('codkit(config-overlay):'))
        return 'config-overlay';
    if (subject.startsWith('codkit(resource):') || subject.startsWith('codkit(resource-file):'))
        return 'resource-file';
    if (subject.startsWith('codkit(removed):'))
        return 'removed';
    if (subject.startsWith('codkit(own):'))
        return 'own';
    if (subject.startsWith('codkit'))
        return 'codkit-generated';
    return 'tree-commit';
}
