import { describe, expect, it } from 'vitest';
import { projectTypeProblems } from '@codkit/type-api';
import { configSchema, projectType, projectTypeFor } from '../src/index.ts';

describe('@codkit/type-npm-package', () => {
	it('passes the type-api contract unconfigured and configured for a monorepo with native build and upstream-preserving licensing', () => {
		expect(projectTypeProblems(projectType)).toEqual([]);

		const parsed = configSchema.parse({
			ownRoot: 'own-code',
			packageRoot: 'packages/cli',
			monorepo: true,
			packageManager: 'pnpm',
			dependencyProof: 'none',
			overlayTargets: ['packages/helper/package.json', { path: 'pnpm-workspace.yaml', pnpmWorkspace: true }],
			commands: {
				build: ['cargo build --release --bin tool'],
				test: { command: 'node --test own-code/test/guard.test.mjs' },
				package: ['node own-code/scripts/pack.mjs']
			},
			outputs: ['.build/tool-*.tar.gz'],
			licensing: {
				upstreamPreserving: {
					patchSetLicence: 'Universal Permissive License (UPL), Version 1.0',
					patchSetLicenceFile: 'LICENSE.md',
					preservedExpression: 'MIT',
					additiveNotice: 'Copyright (c) 2026 Example Author <author@example.org>',
					upstreamLicenceFiles: ['LICENSE', 'packages/cli/LICENSE']
				}
			}
		});
		const configured = projectTypeFor(parsed);
		expect(projectTypeProblems(configured)).toEqual([]);
		expect(configured.id).toBe('npm-package');
		expect(configured.layers.overlayTargets.map((t) => t.path)).toEqual([
			'package.json',
			'packages/cli/package.json',
			'packages/helper/package.json',
			'pnpm-workspace.yaml'
		]);
		expect(configured.layers.overlayTargets.find((t) => t.path === 'pnpm-workspace.yaml')?.pnpmWorkspace).toBe(true);
		expect(configured.build.packageBuild).toHaveLength(1);
		expect(configured.build.packageDistributable).toHaveLength(1);
		expect(configured.build.packageOutputs).toEqual(['.build/tool-*.tar.gz']);
		expect(configured.build.dependencyProof?.receipts).toEqual([]);
		expect(configured.licensing?.upstreamPreserving?.preservedExpression).toBe('MIT');
		expect(configured.licensing?.upstreamPreserving?.upstreamLicenceFiles).toEqual(['LICENSE', 'packages/cli/LICENSE']);
	});

	it('rejects malformed config values', () => {
		expect(configSchema.safeParse({ ownRoot: '../escape' }).success).toBe(false);
		expect(
			configSchema.safeParse({
				ownRoot: 'own',
				licensing: {
					upstreamPreserving: {
						patchSetLicence: 'UPL-1.0',
						preservedExpression: 'MIT',
						additiveNotice: 'line1\nline2',
						upstreamLicenceFiles: ['LICENSE']
					}
				}
			}).success
		).toBe(false);
	});
});
