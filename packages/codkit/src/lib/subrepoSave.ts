/** @scope spec://codkit/modules/codkit/PROP-008#root */
// Multi-repository helpers for `save`, `syncMerge`, `marker new`, and `verify`:
// routed `bytesAtPin`, multi-repo `changesSince` (skipping raw gitlinks on
// `src` to prevent EISDIR), O(1) dormant-child promotion into `codkit.json`,
// and child completeness diff collection.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectType } from '@codkit/type-api';
import { CONFIG_FILE_NAME, loadBaseConfig, serializeBaseConfig } from './configFile.ts';
import type { CodkitConfig } from './configFile.ts';
import { runGit } from './gitx.ts';
import type { OwnedRoot } from './ownedRoots.ts';
import { bytesAtPin } from './pinBytes.ts';
import {
	declaredChildRepos,
	discoverEnclosingChildRepo,
	enclosingRepoChain,
	isMultiRepoType,
	normalizePatchedRepos,
	repoPrefixFromRelPath,
	repoRelPath,
	ROOT_REPO,
	routeTargetPath
} from './subrepoMap.ts';
import { resolveGitDir, tryResolveChildPinSha } from './subrepoPin.ts';
import { revParse } from './treeCache.ts';
import { foreignCommits } from './treeCommits.ts';
import { changesSince } from './treeState.ts';
import type { StateChange, TreeState } from './treeState.ts';
import { configureProjectType } from '../types/configure.ts';
import type { WorkspaceRecord } from './workspaceRegistry.ts';

/**
 * Read a file at the pin, routing through its owning child repository when
 * `targetPath` sits under a declared or discovered child repo.
 */
export function multiRepoBytesAtPin(
	treeDir: string,
	localPinSha: string,
	targetPath: string,
	patchedRepos: readonly string[] | undefined,
	effectiveChildPins?: ReadonlyMap<string, string>
): Uint8Array | null {
	const routed = routeTargetPath(treeDir, targetPath, patchedRepos);
	if (!routed.isChild) {
		return bytesAtPin(treeDir, localPinSha, targetPath);
	}
	if (resolveGitDir(routed.repoDir) === null) {
		return null;
	}
	const childPin = tryResolveChildPinSha(treeDir, localPinSha, routed.repoRelPath, effectiveChildPins);
	if (childPin === null) {
		return null;
	}
	return bytesAtPin(routed.repoDir, childPin, routed.innerPath);
}

/** Check whether an upstream path exists at the pin across root or patched child repos. */
export function multiRepoUpstreamExists(
	treeDir: string,
	localPinSha: string,
	targetPath: string,
	patchedRepos: readonly string[] | undefined,
	effectiveChildPins?: ReadonlyMap<string, string>
): boolean {
	const routed = routeTargetPath(treeDir, targetPath, patchedRepos);
	if (!routed.isChild) {
		return runGit({ args: ['cat-file', '-e', `${localPinSha}:${targetPath}`], cwd: treeDir }).status === 0;
	}
	if (resolveGitDir(routed.repoDir) === null) {
		return false;
	}
	const childPin = tryResolveChildPinSha(treeDir, localPinSha, routed.repoRelPath, effectiveChildPins);
	if (childPin === null) {
		return false;
	}
	return runGit({ args: ['cat-file', '-e', `${childPin}:${routed.innerPath}`], cwd: routed.repoDir }).status === 0;
}

/**
 * Multi-repo `changesSince`: runs `changesSince` on `src` with
 * `--ignore-submodules=all` in multi-repo mode (preventing `EISDIR` on raw
 * `160000` gitlinks), and merges worktree changes from every active child repo
 * prefixed with `<rel>/`.
 */
export function multiRepoChangesSince(options: {
	readonly treeDir: string;
	readonly base: string;
	readonly pinSha: string;
	readonly branch?: string;
	readonly state: TreeState;
	readonly roots: readonly OwnedRoot[];
	readonly type: ProjectType;
	readonly extraRepos?: readonly string[];
	readonly effectiveChildPins?: ReadonlyMap<string, string>;
	readonly forcedPaths?: readonly string[];
	readonly ownedPrefixes?: readonly string[];
	readonly workspace?: WorkspaceRecord;
}): readonly StateChange[] {
	const childRepos = normalizePatchedRepos([...(options.type.layout.patchedRepos ?? []), ...(options.extraRepos ?? [])]).filter(
		(entry) => entry !== ROOT_REPO
	);
	const multiRepo = isMultiRepoType(options.type) || childRepos.length > 0;
	const forcedPaths = options.forcedPaths ?? [];
	const rootForced = multiRepo ? forcedPaths.filter((path) => !routeTargetPath(options.treeDir, path, childRepos).isChild) : forcedPaths;
	const rootChanges = changesSince(
		options.treeDir,
		options.base,
		options.state,
		options.roots,
		rootForced,
		options.ownedPrefixes ?? [],
		options.workspace,
		multiRepo
	);
	if (childRepos.length === 0 || options.state.kind !== 'worktree') {
		return rootChanges;
	}
	const all: StateChange[] = [...rootChanges];
	const seen = new Set(all.map((entry) => entry.path));
	for (const repo of childRepos) {
		const rel = repoRelPath(repo);
		const childDir = join(options.treeDir, ...rel.split('/'));
		if (resolveGitDir(childDir) === null) continue;
		const childPin = tryResolveChildPinSha(options.treeDir, options.pinSha, rel, options.effectiveChildPins);
		const childBase =
			childPin !== null && options.branch !== undefined
				? foreignCommits(childDir, childPin, options.branch).base
				: (revParse(childDir, 'HEAD') ?? childPin);
		if (childBase === null) continue;
		const childForced = forcedPaths
			.map((path) => routeTargetPath(options.treeDir, path, childRepos))
			.filter((routed) => routed.repo === repo)
			.map((routed) => routed.innerPath);
		const subChanges = changesSince(childDir, childBase, { kind: 'worktree' }, [], childForced, [], undefined, true);
		for (const entry of subChanges) {
			const full = `${rel}/${entry.path}`;
			if (!seen.has(full)) {
				seen.add(full);
				all.push({ status: entry.status, path: full });
			}
		}
	}
	return all.sort((left, right) => Buffer.from(left.path).compare(Buffer.from(right.path)));
}

/**
 * O(1) upward `.git` discovery for explicitly named paths: returns any nested
 * child repo prefixes not yet listed in `type.layout.patchedRepos`.
 */
export function discoverPromotedChildRepos(treeDir: string, type: ProjectType, filters: readonly string[]): readonly string[] {
	if (type.layout.protectNestedGitRepos !== true || filters.length === 0) {
		return [];
	}
	const declared = new Set(declaredChildRepos(type));
	const promoted = new Set<string>();
	for (const filter of filters) {
		const clean = filter.replace(/\/+$/u, '');
		if (clean === '') continue;
		const found = discoverEnclosingChildRepo(treeDir, clean);
		if (found !== null && !declared.has(found.repo)) {
			promoted.add(found.repo);
		}
	}
	return [...promoted].sort((left, right) => Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8')));
}

/**
 * Promote newly discovered child repositories canonically into
 * `codkit.json#typeConfig.patchedRepos` and return the reloaded config and
 * reconfigured `ProjectType` so the subsequent `runSync` sees them immediately.
 */
export function promotePatchedReposInConfig(
	patchesDir: string,
	currentConfig: CodkitConfig,
	currentType: ProjectType,
	newlyPromoted: readonly string[]
): { readonly config: CodkitConfig; readonly type: ProjectType; readonly changed: boolean } {
	if (newlyPromoted.length === 0) {
		return { config: currentConfig, type: currentType, changed: false };
	}
	const base = loadBaseConfig(patchesDir);
	if (base === null) {
		return { config: currentConfig, type: currentType, changed: false };
	}
	const rawPatched = base.typeConfig['patchedRepos'];
	const existing = Array.isArray(rawPatched) ? rawPatched.filter((entry): entry is string => typeof entry === 'string') : [];
	const merged = normalizePatchedRepos([...existing, ...newlyPromoted]).filter((entry) => entry !== ROOT_REPO);
	const nextTypeConfig = {
		...base.typeConfig,
		patchedRepos: merged
	};
	const nextBase: CodkitConfig = {
		...base,
		typeConfig: nextTypeConfig
	};
	writeFileSync(join(patchesDir, CONFIG_FILE_NAME), serializeBaseConfig(nextBase), 'utf8');
	const nextMergedConfig: CodkitConfig = {
		...currentConfig,
		typeConfig: {
			...currentConfig.typeConfig,
			patchedRepos: merged
		}
	};
	const nextType = configureProjectType(currentType, nextMergedConfig.typeConfig);
	return { config: nextMergedConfig, type: nextType, changed: true };
}

/** Determine the `# repo:` value for a target path given declared/promoted child repos. */
export function repoHeaderForTarget(treeDir: string, targetPath: string, type: ProjectType, extraRepos: readonly string[] = []): string {
	const childRepos = normalizePatchedRepos([...(type.layout.patchedRepos ?? []), ...extraRepos]).filter((entry) => entry !== ROOT_REPO);
	const routed = routeTargetPath(treeDir, targetPath, childRepos);
	if (routed.isChild) {
		return routed.repo;
	}
	if (type.layout.protectNestedGitRepos === true) {
		const discovered = discoverEnclosingChildRepo(treeDir, targetPath);
		if (discovered !== null) {
			return discovered.repo;
		}
	}
	return ROOT_REPO;
}

/**
 * Collect changed paths across all patched child repos `(childPinSha, childTip)`
 * and return both `<rel>/<innerPath>` changes and the set of updated child
 * gitlink paths in `src` (exempted from `UNTRACKED-INTERVENTION`).
 */
export function collectSubrepoBranchChanges(
	treeDir: string,
	localPinSha: string,
	branch: string,
	childRepos: readonly string[],
	effectiveChildPins?: ReadonlyMap<string, string>,
	externalRepos?: ReadonlySet<string>
): { readonly changed: readonly string[]; readonly updatedGitlinks: ReadonlySet<string> } {
	const expanded = new Set<string>(childRepos);
	for (const repo of childRepos) {
		if (externalRepos?.has(repo)) continue;
		for (const ancestorRel of enclosingRepoChain(treeDir, repoRelPath(repo))) {
			if (ancestorRel !== '') expanded.add(repoPrefixFromRelPath(ancestorRel));
		}
	}
	const changed: string[] = [];
	const updatedGitlinks = new Set<string>();
	for (const repo of expanded) {
		const rel = repoRelPath(repo);
		const childDir = join(treeDir, ...rel.split('/'));
		if (resolveGitDir(childDir) === null) continue;
		const childPin = tryResolveChildPinSha(treeDir, localPinSha, rel, effectiveChildPins);
		const childTip = revParse(childDir, `refs/heads/${branch}`);
		if (childPin === null || childTip === null) continue;
		if (childTip !== childPin && !externalRepos?.has(repo)) {
			updatedGitlinks.add(rel);
		}
		const diff = runGit({ args: ['diff', '--name-only', '-z', '--ignore-submodules=all', childPin, childTip], cwd: childDir });
		if (diff.status !== 0) continue;
		for (const inner of diff.stdout.split('\0')) {
			if (inner !== '') {
				changed.push(`${rel}/${inner}`);
			}
		}
	}
	return { changed, updatedGitlinks };
}
