/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-LAYOUT */
// Tree layout for an npm package or workspace monorepo.

import { multiRepoLayoutFields, oneOwnedDirectory } from '@codkit/type-api';
import type { LayoutArea } from '@codkit/type-api';
import type { NpmPackageTypeConfig } from './configSchema.ts';

export const LOCKFILES: readonly string[] = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock'];

export const DEFAULT_CLEANUP_WHITELIST: readonly string[] = ['node_modules', '.build', 'dist', 'target'];

export function treePath(base: string, relative: string): string {
	return base === '.' || base === '' ? relative : `${base}/${relative}`;
}

export function ownRootProblem(value: string): string | null {
	if (value === '') return 'must not be empty';
	if (value.startsWith('/') || value.endsWith('/')) return 'must be a relative path with no leading or trailing slash';
	if (value.includes('\\')) return 'must use forward slashes';
	const segments = value.split('/');
	if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
		return 'must not contain empty, dot or dot-dot segments';
	}
	return null;
}

export function makeLayout(config: NpmPackageTypeConfig): LayoutArea {
	const whitelist = [...new Set([...DEFAULT_CLEANUP_WHITELIST, ...(config.cleanupWhitelist ?? [])])];
	const ownBuildOutputs = config.ownBuildOutputs ?? [];
	return {
		ownRootProblem,
		ownRoots: (layoutConfig) => oneOwnedDirectory(layoutConfig.ownRoot, ownBuildOutputs),
		ownExtensionPath: () => null,
		forbiddenPatchTargets: LOCKFILES,
		cleanupWhitelist: whitelist,
		...multiRepoLayoutFields(config)
	};
}
