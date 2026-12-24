/** @scope spec://codkit/modules/codkit/PROP-008#root */
// Multi-repository prefix validation, longest-prefix routing, and O(1)
// enclosing-repository discovery for nested DEPS child checkouts.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectType } from '@codkit/type-api';

/** Canonical GN prefix of the root fork repository. */
export const ROOT_REPO = '//';

const CHILD_REPO_PATTERN = /^\/\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u;

export type RoutedTarget = {
	/** GN repo prefix: `"//"` for root, or `"//<rel>"` for a child repo. */
	readonly repo: string;
	/** Tree-relative POSIX path of the repo root (`""` for root, `"v8"` for `"//v8"`). */
	readonly repoRelPath: string;
	/** Absolute filesystem directory of the repo root. */
	readonly repoDir: string;
	/** Path of the target relative to `repoDir` (`"foo.cc"` inside `"v8"`). */
	readonly innerPath: string;
	/** True when routed into a nested child repo rather than the root tree. */
	readonly isChild: boolean;
};

/** True when `value` is a valid non-root GN repo prefix `"//<safe-rel>"`. */
export function isValidChildRepoPrefix(value: string): boolean {
	if (!CHILD_REPO_PATTERN.test(value)) {
		return false;
	}
	const segments = value.slice(2).split('/');
	return !segments.some((segment) => segment === '' || segment === '.' || segment === '..');
}

/** True when `value` is `"//"` or a valid child GN repo prefix `"//<safe-rel>"`. */
export function isValidRepoPrefix(value: string): boolean {
	return value === ROOT_REPO || isValidChildRepoPrefix(value);
}

/** Strip `"//"` from a GN repo prefix (`"//"` -> `""`, `"//v8"` -> `"v8"`). */
export function repoRelPath(repo: string): string {
	return repo === ROOT_REPO ? '' : repo.slice(2);
}

/** Build a GN repo prefix from a tree-relative POSIX path (`""` -> `"//"`, `"v8"` -> `"//v8"`). */
export function repoPrefixFromRelPath(rel: string): string {
	return rel === '' ? ROOT_REPO : `${ROOT_REPO}${rel}`;
}

/** Canonical deduplicated repo list with `"//"` first followed by sorted child prefixes. */
export function normalizePatchedRepos(repos: readonly string[] | undefined): readonly string[] {
	if (repos === undefined || repos.length === 0) {
		return [ROOT_REPO];
	}
	const children = [...new Set(repos.filter((entry) => entry !== ROOT_REPO && isValidChildRepoPrefix(entry)))].sort((left, right) =>
		Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8'))
	);
	return [ROOT_REPO, ...children];
}

/** True when `repos` includes at least one nested child repository. */
export function hasChildRepos(repos: readonly string[] | undefined): boolean {
	return repos !== undefined && repos.some((entry) => entry !== ROOT_REPO && isValidChildRepoPrefix(entry));
}

/** True when a project type operates on trees that may hold nested Git repositories. */
export function isMultiRepoType(type: Pick<ProjectType, 'layout'> | undefined): boolean {
	return type?.layout.protectNestedGitRepos === true || hasChildRepos(type?.layout.patchedRepos);
}

/** Declared child repo prefixes (excluding `"//"`) sorted deterministically. */
export function declaredChildRepos(type: Pick<ProjectType, 'layout'> | undefined): readonly string[] {
	return normalizePatchedRepos(type?.layout.patchedRepos).filter((entry) => entry !== ROOT_REPO);
}

/** Union of declared child repos and any additional child repo prefixes (e.g. from patch headers). */
export function activeChildRepos(type: Pick<ProjectType, 'layout'> | undefined, extraRepos: readonly string[] = []): readonly string[] {
	const set = new Set<string>(declaredChildRepos(type));
	for (const repo of extraRepos) {
		if (repo !== ROOT_REPO && isValidChildRepoPrefix(repo)) {
			set.add(repo);
		}
	}
	return [...set].sort((left, right) => Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8')));
}

/** Segment depth of a repo prefix (`"//"` = 0, `"//v8"` = 1, `"//third_party/skia"` = 2). */
export function repoDepth(repo: string): number {
	const rel = repoRelPath(repo);
	return rel === '' ? 0 : rel.split('/').length;
}

/** Sort repo prefixes deepest-first (tie-breaking by UTF-8 byte order). */
export function deepestFirstRepos(repos: readonly string[]): readonly string[] {
	return [...new Set(repos)].sort((left, right) => {
		const diff = repoDepth(right) - repoDepth(left);
		return diff !== 0 ? diff : Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8'));
	});
}

/** Longest-prefix routing of a `src`-relative POSIX path into its owning repository. */
export function routeTargetPath(treeDir: string, targetPath: string, patchedRepos: readonly string[] | undefined): RoutedTarget {
	const normalized = targetPath.split('\\').join('/');
	let bestRepo = ROOT_REPO;
	let bestRel = '';
	for (const candidate of normalizePatchedRepos(patchedRepos)) {
		if (candidate === ROOT_REPO) continue;
		const rel = repoRelPath(candidate);
		if (normalized.startsWith(`${rel}/`) && rel.length > bestRel.length) {
			bestRepo = candidate;
			bestRel = rel;
		}
	}
	if (bestRel === '') {
		return {
			repo: ROOT_REPO,
			repoRelPath: '',
			repoDir: treeDir,
			innerPath: normalized,
			isChild: false
		};
	}
	return {
		repo: bestRepo,
		repoRelPath: bestRel,
		repoDir: join(treeDir, ...bestRel.split('/')),
		innerPath: normalized.slice(bestRel.length + 1),
		isChild: true
	};
}

/**
 * O(1) upward `.git` lookup from a `src`-relative target path to find its deepest
 * enclosing nested child repository strictly below `treeDir`. Returns null when
 * the target belongs to the root repository.
 */
export function discoverEnclosingChildRepo(treeDir: string, targetPath: string): RoutedTarget | null {
	const normalized = targetPath.split('\\').join('/');
	const segments = normalized.split('/');
	for (let length = segments.length - 1; length >= 1; length -= 1) {
		const rel = segments.slice(0, length).join('/');
		const candidateDir = join(treeDir, ...segments.slice(0, length));
		if (existsSync(join(candidateDir, '.git'))) {
			return {
				repo: repoPrefixFromRelPath(rel),
				repoRelPath: rel,
				repoDir: candidateDir,
				innerPath: segments.slice(length).join('/'),
				isChild: true
			};
		}
	}
	return null;
}

/**
 * Return the enclosing repository chain from root `""` down to `relPath`,
 * including any intermediate directory carrying `.git` (for nested gitlinks
 * such as `src -> third_party/outer -> third_party/outer/inner`).
 */
export function enclosingRepoChain(treeDir: string, relPath: string): readonly string[] {
	const normalized = relPath.split('\\').join('/');
	if (normalized === '') {
		return [''];
	}
	const segments = normalized.split('/');
	const chain: string[] = [''];
	for (let length = 1; length < segments.length; length += 1) {
		const prefix = segments.slice(0, length).join('/');
		if (existsSync(join(treeDir, ...segments.slice(0, length), '.git'))) {
			chain.push(prefix);
		}
	}
	chain.push(normalized);
	return chain;
}

/** Return the immediate enclosing parent repo prefix for a child repo in `knownRepos`. */
export function immediateParentRepo(childRepo: string, knownRepos: readonly string[]): string {
	const rel = repoRelPath(childRepo);
	let best = ROOT_REPO;
	let bestLen = 0;
	for (const candidate of knownRepos) {
		if (candidate === childRepo || candidate === ROOT_REPO) continue;
		const candRel = repoRelPath(candidate);
		if (rel.startsWith(`${candRel}/`) && candRel.length > bestLen) {
			best = candidate;
			bestLen = candRel.length;
		}
	}
	return best;
}
