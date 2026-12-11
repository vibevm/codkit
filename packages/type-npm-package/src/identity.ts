/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-IDENTITY */
// Upstream identity for an npm package or monorepo.

import type { FingerprintFiles, IdentityArea, TreeFingerprint } from '@codkit/type-api';
import type { NpmPackageTypeConfig } from './configSchema.ts';
import { treePath } from './layout.ts';

export const DEFAULT_TAG_PATTERN = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u;
export const ROOT_MANIFEST_PATH = 'package.json';

export function manifestPathOf(packageRoot: string | undefined): string {
	return treePath(packageRoot ?? '.', 'package.json');
}

export function tagPatternOf(config: NpmPackageTypeConfig): RegExp {
	if (config.identity?.tagPattern === undefined) return DEFAULT_TAG_PATTERN;
	try {
		return new RegExp(config.identity.tagPattern, 'u');
	} catch {
		return DEFAULT_TAG_PATTERN;
	}
}

function checkManifestContent(manifestPath: string, nameField: string) {
	return (files: FingerprintFiles): string | null => {
		const raw = files.get(manifestPath);
		if (raw === undefined || raw === null) return 'file is absent or unreadable';
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return 'is not valid JSON';
		}
		if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return 'must be a JSON object';
		}
		const field = (parsed as Record<string, unknown>)[nameField];
		if (typeof field !== 'string' || field.trim() === '') {
			return `does not declare a non-empty string "${nameField}"`;
		}
		return null;
	};
}

export function makeIdentity(config: NpmPackageTypeConfig): IdentityArea {
	const manifestPath = config.identity?.manifestPath ?? manifestPathOf(config.packageRoot);
	const nameField = config.identity?.nameField ?? 'name';
	const fingerprints: TreeFingerprint[] = [
		{
			path: ROOT_MANIFEST_PATH,
			kind: 'file',
			why: 'root npm manifest of the upstream repository',
			...(manifestPath === ROOT_MANIFEST_PATH ? { contentProblem: checkManifestContent(manifestPath, nameField) } : {})
		}
	];
	if (manifestPath !== ROOT_MANIFEST_PATH) {
		fingerprints.push({
			path: manifestPath,
			kind: 'file',
			why: 'target npm package manifest inside the workspace',
			contentProblem: checkManifestContent(manifestPath, nameField)
		});
	}
	for (const extra of config.identity?.extraFingerprints ?? []) {
		if (!fingerprints.some((fp) => fp.path === extra)) {
			fingerprints.push({ path: extra, kind: 'file', why: 'declared upstream repository fingerprint' });
		}
	}
	return {
		tagPattern: tagPatternOf(config),
		tagShape: 'a release tag such as v1.2.3 or 1.2.3',
		fingerprints
	};
}
