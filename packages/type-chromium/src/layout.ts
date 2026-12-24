/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-LAYOUT */
// Tree layout rules for Chromium-family forks: nested Git repo protection,
// build/gclient cleanup whitelist, and optional touched-upstream file budget.

import { oneOwnedDirectory } from '@codkit/type-api';
import type { LayoutArea, Refusal } from '@codkit/type-api';
import type { ChromiumTypeConfig } from './configSchema.ts';
import { isSafeTreePath } from './configSchema.ts';

/** Top-level directories owned by upstream Chromium or build/tool state. */
export const RESERVED_UPSTREAM_TOP_LEVEL: readonly string[] = [
	'.git',
	'.cipd',
	'.depot_tools',
	'base',
	'build',
	'buildtools',
	'chrome',
	'components',
	'content',
	'net',
	'out',
	'services',
	'third_party',
	'tools',
	'ui',
	'v8'
];

export const DEFAULT_CLEANUP_WHITELIST: readonly string[] = [
	'/out/',
	'/out*/',
	'/.gclient',
	'/.gclient_entries',
	'/.cipd/',
	'/.depot_tools/',
	'/build/util/LASTCHANGE',
	'/build/util/LASTCHANGE.*'
];

export const FORBIDDEN_PATCH_TARGETS: readonly string[] = ['chrome/VERSION', '.gclient', '.gclient_entries'];

export function ownRootProblem(ownRoot: string): Refusal {
	if (!isSafeTreePath(ownRoot)) {
		return 'ownRoot must be a safe POSIX tree-relative path without leading/trailing slashes or ".."';
	}
	const top = ownRoot.split('/')[0] ?? '';
	if (RESERVED_UPSTREAM_TOP_LEVEL.includes(top)) {
		return `ownRoot "${ownRoot}" sits inside reserved upstream/tool directory "${top}"; choose a dedicated top-level product directory (for example "vibevm")`;
	}
	return null;
}

export function makeLayout(config: ChromiumTypeConfig): LayoutArea {
	const outDir = config.gn?.outDir;
	const whitelist = [...DEFAULT_CLEANUP_WHITELIST];
	if (outDir !== undefined) {
		const topOut = `/${outDir.split('/')[0] ?? outDir}/`;
		if (!whitelist.includes(topOut)) {
			whitelist.push(topOut);
		}
	}
	const normalizedPatchedRepos =
		config.patchedRepos === undefined || config.patchedRepos.length === 0
			? undefined
			: ['//', ...[...new Set(config.patchedRepos.filter((entry) => entry !== '//'))].sort()];
	return {
		ownRootProblem,
		ownRoots: ({ ownRoot }) => oneOwnedDirectory(ownRoot),
		ownExtensionPath: () => null,
		cleanupWhitelist: whitelist,
		protectNestedGitRepos: true,
		...(normalizedPatchedRepos === undefined ? {} : { patchedRepos: normalizedPatchedRepos }),
		...(config.maxTouchedUpstreamFiles === undefined ? {} : { maxTouchedUpstreamFiles: config.maxTouchedUpstreamFiles }),
		forbiddenPatchTargets: FORBIDDEN_PATCH_TARGETS
	};
}
