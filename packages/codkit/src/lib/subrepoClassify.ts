/** @scope spec://codkit/modules/codkit/PROP-008#classify */
// Multi-repository upgrade classification, rename detection, shallow-child
// cause degradation, and cycle materialize/resolve helpers.

import { join } from 'node:path';
import type { ProjectType } from '@codkit/type-api';
import { findCause } from './cause.ts';
import type { Cause } from './cause.ts';
import { classifyArtifacts } from './classifyEngine.ts';
import type { ArtifactClassification, ClassificationArtifact, MergeFileRunner } from './classifyEngine.ts';
import { porcelainZEntries } from './driftGuard.ts';
import type { PorcelainEntry } from './driftGuard.ts';
import { runGit, runGitBytes } from './gitx.ts';
import { ckError } from './messages.ts';
import { detectRenames } from './renames.ts';
import type { UpstreamRename } from './renames.ts';
import { activeChildRepos, normalizePatchedRepos, repoRelPath, ROOT_REPO, routeTargetPath } from './subrepoMap.ts';
import { resolveChildPinSha, resolveGitDir, tryResolveChildPinSha } from './subrepoPin.ts';
import { revParse } from './treeCache.ts';

/**
 * Run `detectRenames` on `src` plus every active child repository whose pin
 * moved between `oldPin` and `newPin`, mapping child paths back to `src`-relative.
 */
export function multiRepoDetectRenames(options: {
	readonly treeDir: string;
	readonly oldPin: string;
	readonly newPin: string;
	readonly childRepos: readonly string[];
	readonly threshold?: number;
	readonly oldChildPins?: ReadonlyMap<string, string> | undefined;
	readonly newChildPins?: ReadonlyMap<string, string> | undefined;
}): readonly UpstreamRename[] {
	const rootRenames = detectRenames({
		cwd: options.treeDir,
		oldPin: options.oldPin,
		newPin: options.newPin,
		...(options.threshold === undefined ? {} : { threshold: options.threshold })
	});
	if (options.childRepos.length === 0) {
		return rootRenames;
	}
	const out: UpstreamRename[] = [...rootRenames];
	for (const repo of options.childRepos) {
		const rel = repoRelPath(repo);
		const childDir = join(options.treeDir, ...rel.split('/'));
		if (resolveGitDir(childDir) === null) continue;
		const oldChildPin = tryResolveChildPinSha(options.treeDir, options.oldPin, rel, options.oldChildPins);
		const newChildPin = tryResolveChildPinSha(options.treeDir, options.newPin, rel, options.newChildPins);
		if (oldChildPin === null || newChildPin === null || oldChildPin === newChildPin) continue;
		if (revParse(childDir, oldChildPin) === null || revParse(childDir, newChildPin) === null) continue;
		const childRenames = detectRenames({
			cwd: childDir,
			oldPin: oldChildPin,
			newPin: newChildPin,
			...(options.threshold === undefined ? {} : { threshold: options.threshold })
		});
		for (const rename of childRenames) {
			out.push({
				from: `${rel}/${rename.from}`,
				to: `${rel}/${rename.to}`,
				similarity: rename.similarity,
				needsReview: rename.needsReview
			});
		}
	}
	return out;
}

/**
 * Classify artifacts across `src` and every active child repository.
 * Single-repo patch sets pass straight through `classifyArtifacts` unchanged.
 */
export function multiRepoClassifyArtifacts(options: {
	readonly type: ProjectType;
	readonly treeDir: string;
	readonly artifacts: readonly ClassificationArtifact[];
	readonly oldPin: string;
	readonly newRef: string;
	readonly mergeFile?: MergeFileRunner;
	readonly extraChildRepos?: readonly string[] | undefined;
	readonly oldChildPins?: ReadonlyMap<string, string> | undefined;
	readonly newChildPins?: ReadonlyMap<string, string> | undefined;
}): readonly ArtifactClassification[] {
	const patchRepos = options.artifacts
		.filter((item): item is Extract<ClassificationArtifact, { readonly kind: 'patch' }> => item.kind === 'patch')
		.map((item) => item.patch.header.repo)
		.filter((repo) => repo !== ROOT_REPO);
	const childRepos = activeChildRepos(options.type, [...patchRepos, ...(options.extraChildRepos ?? [])]);
	if (childRepos.length === 0) {
		return classifyArtifacts(options);
	}
	const allRepos = normalizePatchedRepos(childRepos);
	const byRepo = new Map<string, ClassificationArtifact[]>();
	for (const repo of allRepos) byRepo.set(repo, []);
	for (const artifact of options.artifacts) {
		const target =
			artifact.kind === 'patch'
				? (artifact.baseTargetPath ?? artifact.patch.targetPath)
				: artifact.kind === 'rule'
					? artifact.rule.target
					: artifact.overlay.target;
		const routed = routeTargetPath(options.treeDir, target, allRepos);
		byRepo.get(routed.repo)?.push(artifact);
	}

	const results: ArtifactClassification[] = [];
	const rootArtifacts = byRepo.get(ROOT_REPO) ?? [];
	if (rootArtifacts.length > 0) {
		results.push(
			...classifyArtifacts({
				...options,
				artifacts: rootArtifacts
			})
		);
	}

	for (const repo of childRepos) {
		const repoArtifacts = byRepo.get(repo) ?? [];
		if (repoArtifacts.length === 0) continue;
		const rel = repoRelPath(repo);
		const childDir = join(options.treeDir, ...rel.split('/'));
		if (resolveGitDir(childDir) === null) {
			throw ckError('PIN-UNREACHABLE', `sub-repository ${repo} is not hydrated at ${childDir}`, 'run gclient sync before forecasting');
		}
		const oldChildPin = resolveChildPinSha(options.treeDir, options.oldPin, rel, options.oldChildPins);
		const newChildPin = resolveChildPinSha(options.treeDir, options.newRef, rel, options.newChildPins);
		if (revParse(childDir, oldChildPin) === null) {
			throw ckError('PIN-UNREACHABLE', `sub-repository ${repo} does not contain old pin ${oldChildPin.slice(0, 8)}`, 'run gclient sync');
		}
		if (revParse(childDir, newChildPin) === null) {
			throw ckError(
				'PIN-UNREACHABLE',
				`sub-repository ${repo} does not contain target pin ${newChildPin.slice(0, 8)}`,
				'fetch the target commit in the sub-repository'
			);
		}
		// Fast-path: when a child repo pin did not move, remap inner paths and classify cleanly against same pin.
		const innerArtifacts = repoArtifacts.map((artifact) => stripChildPrefixFromArtifact(artifact, rel));
		const childClassified = classifyArtifacts({
			type: options.type,
			treeDir: childDir,
			artifacts: innerArtifacts,
			oldPin: oldChildPin,
			newRef: newChildPin,
			...(options.mergeFile === undefined ? {} : { mergeFile: options.mergeFile })
		});
		for (const item of childClassified) {
			results.push({
				...item,
				targetPath: `${rel}/${item.targetPath}`
			});
		}
	}
	return results;
}

/**
 * Find the upstream cause commit for a child-repo artifact. If the child
 * repository is shallow and lacks intermediate history between `oldChildPin`
 * and `newChildPin`, degrades honestly to `{ cause: null, shallowSubrepo: true }`.
 */
export function findSubrepoCause(options: {
	readonly treeDir: string;
	readonly oldPin: string;
	readonly newRef: string;
	readonly repo: string;
	readonly targetPath: string;
	readonly ranges?: readonly { readonly start: number; readonly end: number }[];
	readonly oldChildPins?: ReadonlyMap<string, string> | undefined;
	readonly newChildPins?: ReadonlyMap<string, string> | undefined;
	readonly allowNonAncestorFallback?: boolean | undefined;
}): { readonly cause: Cause | null; readonly shallowSubrepo: boolean } {
	const rel = repoRelPath(options.repo);
	const childDir = join(options.treeDir, ...rel.split('/'));
	const innerPath = options.targetPath.startsWith(`${rel}/`) ? options.targetPath.slice(rel.length + 1) : options.targetPath;
	const oldChildPin = tryResolveChildPinSha(options.treeDir, options.oldPin, rel, options.oldChildPins);
	const newChildPin = tryResolveChildPinSha(options.treeDir, options.newRef, rel, options.newChildPins);
	if (oldChildPin === null || newChildPin === null || oldChildPin === newChildPin) {
		return options.allowNonAncestorFallback === true && newChildPin !== null
			? { cause: { sha: newChildPin, approx: true }, shallowSubrepo: false }
			: { cause: null, shallowSubrepo: true };
	}
	const isAncestor = runGit({ args: ['merge-base', '--is-ancestor', oldChildPin, newChildPin], cwd: childDir }).status === 0;
	if (!isAncestor) {
		return options.allowNonAncestorFallback === true
			? { cause: { sha: newChildPin, approx: true }, shallowSubrepo: false }
			: { cause: null, shallowSubrepo: true };
	}
	try {
		const cause = findCause({
			cwd: childDir,
			oldPin: oldChildPin,
			newPin: newChildPin,
			target: innerPath,
			ranges: options.ranges ?? [],
			...(options.allowNonAncestorFallback === true ? { allowNonAncestorFallback: true } : {})
		});
		return { cause, shallowSubrepo: false };
	} catch {
		return options.allowNonAncestorFallback === true
			? { cause: { sha: newChildPin, approx: true }, shallowSubrepo: false }
			: { cause: null, shallowSubrepo: true };
	}
}

/** Read a blob from `src` or its owning child repository for `cycleMaterialize` / `cycleResolve`. */
export function multiRepoShowBlob(
	treeDir: string,
	srcCommitSha: string,
	targetPath: string,
	childRepos: readonly string[],
	childPins?: ReadonlyMap<string, string>
): Uint8Array | null {
	const routed = routeTargetPath(treeDir, targetPath, childRepos);
	if (!routed.isChild) {
		const shown = runGitBytes({ args: ['show', `${srcCommitSha}:${targetPath}`], cwd: treeDir });
		return shown.status === 0 ? shown.stdout : null;
	}
	const childPin = tryResolveChildPinSha(treeDir, srcCommitSha, routed.repoRelPath, childPins);
	if (childPin === null) return null;
	const shown = runGitBytes({ args: ['show', `${childPin}:${routed.innerPath}`], cwd: routed.repoDir });
	return shown.status === 0 ? shown.stdout : null;
}

/** Collect `git status --porcelain -z` across `src` (ignoring raw submodules) and all active child repos. */
export function multiRepoPorcelainStatus(
	treeDir: string,
	childRepos: readonly string[],
	ignoreSubmodules: boolean
): readonly PorcelainEntry[] {
	const rootStatus = runGit({
		args: ['status', '--porcelain', '-z', ...(ignoreSubmodules ? ['--ignore-submodules=all'] : [])],
		cwd: treeDir
	});
	const entries: PorcelainEntry[] = rootStatus.status === 0 ? [...porcelainZEntries(rootStatus.stdout)] : [];
	for (const repo of childRepos) {
		const rel = repoRelPath(repo);
		const childDir = join(treeDir, ...rel.split('/'));
		if (resolveGitDir(childDir) === null) continue;
		const sub = runGit({ args: ['status', '--porcelain', '-z', '--ignore-submodules=all'], cwd: childDir });
		if (sub.status !== 0) continue;
		for (const entry of porcelainZEntries(sub.stdout)) {
			entries.push({ status: entry.status, path: `${rel}/${entry.path}` });
		}
	}
	return entries;
}

function stripChildPrefixFromArtifact(artifact: ClassificationArtifact, rel: string): ClassificationArtifact {
	const strip = (p: string): string => (p.startsWith(`${rel}/`) ? p.slice(rel.length + 1) : p);
	if (artifact.kind === 'patch') {
		return {
			...artifact,
			patch: {
				...artifact.patch,
				targetPath: strip(artifact.patch.targetPath)
			},
			...(artifact.baseTargetPath === undefined ? {} : { baseTargetPath: strip(artifact.baseTargetPath) }),
			...(artifact.newTargetPath === undefined ? {} : { newTargetPath: strip(artifact.newTargetPath) })
		};
	}
	if (artifact.kind === 'rule') {
		return {
			...artifact,
			rule: { ...artifact.rule, target: strip(artifact.rule.target) }
		};
	}
	return {
		...artifact,
		overlay: { ...artifact.overlay, target: strip(artifact.overlay.target) }
	};
}
