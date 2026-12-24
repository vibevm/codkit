// Proves multi-repository support (`patchedRepos` + `protectNestedGitRepos`)
// across ALL 7 official project types and runs a real-Git E2E flow on `generic`.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { isSafeRepoPrefix, multiRepoLayoutFields } from '@codkit/type-api';
import { configureProjectType } from '../../src/types/configure.ts';
import { resolveProjectType } from '../../src/types/registry.ts';
import { parseBaseConfig, serializeBaseConfig } from '../../src/lib/configFile.ts';
import { parseOwnManifest, serializeOwnManifest } from '../../src/lib/layers/ownManifest.ts';
import { cli, gitIn } from './subrepoFixture.ts';

const temps: string[] = [];
afterAll(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const SAMPLE_SHA = '1'.repeat(40);

const BASE_TYPE_CONFIGS: ReadonlyArray<{ readonly id: string; readonly base: Record<string, unknown> }> = [
	{ id: 'vscode', base: { ownRoot: 'src/vs/patchset' } },
	{ id: 'generic', base: { ownRoot: 'own' } },
	{ id: 'theia', base: { ownRoot: 'packages/own', ownPackageName: '@own/theia', applicationRoot: 'applications/own' } },
	{ id: 'vscode-extension', base: { ownRoot: 'src/own', extensionRoot: '.' } },
	{ id: 'npm-package', base: { ownRoot: 'own', packageRoot: '.' } },
	{ id: 'chromium', base: { ownRoot: 'vibevm' } },
	{ id: 'brave', base: { ownRoot: 'vibevm', brave: { tag: 'v1.89.132', sha: SAMPLE_SHA } } }
];

describe('all 7 official project types support multi-repository configurations', () => {
	it('validates repo prefixes and normalizes multiRepoLayoutFields in @codkit/type-api', () => {
		expect(isSafeRepoPrefix('//')).toBe(true);
		expect(isSafeRepoPrefix('//libs/core')).toBe(true);
		expect(isSafeRepoPrefix('libs/core')).toBe(false);
		expect(isSafeRepoPrefix('//../escape')).toBe(false);
		expect(isSafeRepoPrefix('//libs/core/')).toBe(false);

		expect(multiRepoLayoutFields({})).toEqual({});
		expect(multiRepoLayoutFields({ patchedRepos: ['//b', '//a', '//'] })).toEqual({
			patchedRepos: ['//', '//a', '//b'],
			protectNestedGitRepos: true
		});
		expect(multiRepoLayoutFields({ protectNestedGitRepos: true })).toEqual({
			protectNestedGitRepos: true
		});
	});

	it('accepts patchedRepos + protectNestedGitRepos on every official type and rejects unsafe prefixes', async () => {
		for (const entry of BASE_TYPE_CONFIGS) {
			const type = await resolveProjectType(entry.id);

			// 1. Omitted patchedRepos preserves single-repo mode for all non-Brave types
			const plain = configureProjectType(type, type.configSchema.parse(entry.base));
			if (entry.id !== 'brave') {
				expect(plain.layout.patchedRepos, entry.id).toBeUndefined();
			}

			// 2. Declared patchedRepos enables multi-repo layout + nested-git protection on every type
			const multiRaw = type.configSchema.parse({
				...entry.base,
				patchedRepos: ['//libs/beta', '//libs/alpha']
			});
			const multi = configureProjectType(type, multiRaw);
			expect(multi.layout.patchedRepos, entry.id).toContain('//');
			expect(multi.layout.patchedRepos, entry.id).toContain('//libs/alpha');
			expect(multi.layout.patchedRepos, entry.id).toContain('//libs/beta');
			expect(multi.layout.protectNestedGitRepos, entry.id).toBe(true);

			// 3. Unsafe repo prefix is refused by configSchema
			expect(type.configSchema.safeParse({ ...entry.base, patchedRepos: ['libs/no-prefix'] }).success, `${entry.id}: missing //`).toBe(
				false
			);
			expect(type.configSchema.safeParse({ ...entry.base, patchedRepos: ['//../escape'] }).success, `${entry.id}: path escape`).toBe(false);
		}
	});

	it('runs real-Git load, marker new, save, verify, explain, status --deep, and load --fresh on generic multi-repo tree', () => {
		const root = mkdtempSync(join(tmpdir(), 'codkit-generic-multirepo-'));
		temps.push(root);
		const upstream = join(root, 'upstream');
		const sub = join(upstream, 'libs', 'core');
		const patchset = join(root, 'patchset');
		mkdirSync(sub, { recursive: true });
		mkdirSync(join(patchset, 'delta', 'own', 'tests'), { recursive: true });

		// 1. Nested git submodule at libs/core
		gitIn(sub, ['init', '-b', 'main']);
		writeFileSync(join(sub, 'util.ts'), '// core util\nexport const baseVal = 1;\n');
		gitIn(sub, ['add', 'util.ts']);
		gitIn(sub, ['commit', '-m', 'init libs/core']);
		const subPinSha = gitIn(sub, ['rev-parse', 'HEAD']);

		// 2. Generic root repo with 160000 gitlink to libs/core
		gitIn(upstream, ['init', '-b', 'main']);
		writeFileSync(join(upstream, 'README.md'), '# generic multi-repo upstream\n');
		gitIn(upstream, ['add', 'README.md']);
		gitIn(upstream, ['update-index', '--add', '--cacheinfo', `160000,${subPinSha},libs/core`]);
		gitIn(upstream, ['commit', '-m', 'v1.0.0']);
		const pinSha = gitIn(upstream, ['rev-parse', 'HEAD']);
		const pinDate = gitIn(upstream, ['show', '-s', '--format=%cs', pinSha]);
		gitIn(upstream, ['tag', 'v1.0.0', pinSha]);

		// 3. Generic patchset declaring patchedRepos: ["//libs/core"]
		const cfg = parseBaseConfig(
			{
				codkitConfig: 4,
				discipline: 'minimal-intervention@1',
				type: 'generic',
				upstreamAnchorCommit: pinSha,
				pin: { tag: 'v1.0.0', sha: pinSha, date: pinDate },
				typeConfig: {
					ownRoot: 'own',
					patchedRepos: ['//libs/core']
				},
				generatedBranchPrefix: 'codkit/applied/',
				cycleBranchPrefix: 'codkit/cycle/',
				releaseRefPrefix: 'codkit/release/',
				publishRemoteUrl: null,
				buildWatchFile: null,
				conventionsExtensionFile: null
			},
			'codkit.json'
		);
		writeFileSync(join(patchset, 'codkit.json'), serializeBaseConfig(cfg), 'utf8');
		writeFileSync(
			join(patchset, 'delta', 'own', 'patchset.delta.json'),
			serializeOwnManifest(
				parseOwnManifest({
					codkitOwnManifest: 2,
					units: [
						{
							id: 'CK-lib-001',
							layer: 'own',
							type: 'extend',
							category: 'own',
							owner: 'core-team',
							reason: 'generic multi-repo own unit',
							link: 'none',
							cause: 'none',
							pin: `v1.0.0@${pinSha}`,
							contractTests: ['CK-lib-002'],
							roots: ['tests/']
						}
					],
					serviceOverrides: []
				})
			),
			'utf8'
		);
		writeFileSync(join(patchset, 'delta', 'own', 'tests', 'core.test.ts'), "test('CK-lib-002', () => {});\n");
		writeFileSync(
			join(patchset, 'delta', 'owners.json'),
			`${JSON.stringify({ codkitOwners: 1, owners: { 'core-team': { contact: 'core@example.invalid', paths: ['libs/**'] } } }, null, 2)}\n`
		);
		writeFileSync(join(patchset, '.gitignore'), '.codkit/\ncodkit.local.json\n');
		gitIn(patchset, ['init', '-b', 'main']);
		gitIn(patchset, ['config', 'user.name', 'Test Author']);
		gitIn(patchset, ['config', 'user.email', 'author@example.invalid']);
		gitIn(patchset, ['add', '-A']);
		gitIn(patchset, ['commit', '-m', 'init generic multi-repo patchset']);

		// 4. load -> marker new -> edit -> save -> verify -> explain -> status --deep -> load --fresh
		const loaded = cli(patchset, ['--offline', 'load', '--patches-dir', patchset, '--fork-dir', upstream]);
		expect(loaded.exitCode, loaded.stderr).toBe(0);
		expect(gitIn(upstream, ['status', '--porcelain'])).toBe('');
		expect(gitIn(sub, ['status', '--porcelain'])).toBe('');

		const marked = cli(patchset, [
			'--offline',
			'marker',
			'new',
			'libs/core/util.ts',
			'--id',
			'CK-lib-002',
			'--type',
			'extend',
			'--owner',
			'core-team',
			'--reason',
			'extend submodule util',
			'--patches-dir',
			patchset,
			'--fork-dir',
			upstream
		]);
		expect(marked.exitCode, marked.stderr).toBe(0);
		writeFileSync(
			join(sub, 'util.ts'),
			readFileSync(join(sub, 'util.ts'), 'utf8').replace('// codkit:end CK-lib-002', 'export const extraVal = 2;\n// codkit:end CK-lib-002')
		);

		const saved = cli(patchset, ['--offline', 'save', '--patches-dir', patchset, '--fork-dir', upstream]);
		expect(saved.exitCode, saved.stderr).toBe(0);
		const patchText = readFileSync(join(patchset, 'delta', 'patches', 'libs__core__util.ts.ckpatch'), 'utf8');
		expect(patchText).toContain('# repo: //libs/core');
		expect(patchText).toContain('+export const extraVal = 2;');

		gitIn(patchset, ['add', 'delta/patches']);
		gitIn(patchset, ['commit', '-m', 'save generic subrepo patch']);

		const verified = cli(patchset, ['--offline', 'verify', '--patches-dir', patchset, '--fork-dir', upstream]);
		expect(verified.exitCode, verified.stdout + verified.stderr).toBe(0);

		const explained = cli(patchset, [
			'--offline',
			'--json',
			'explain',
			'libs/core/util.ts',
			'--patches-dir',
			patchset,
			'--fork-dir',
			upstream
		]);
		expect(explained.exitCode, explained.stderr).toBe(0);
		const explainJson = JSON.parse(explained.stdout) as { data: { repo: string; blameRanges: Array<{ layer: string }> } };
		expect(explainJson.data.repo).toBe('//libs/core');
		expect(explainJson.data.blameRanges.some((r) => r.layer === 'upstream')).toBe(true);
		expect(explainJson.data.blameRanges.some((r) => r.layer === 'patch')).toBe(true);

		const stDeep = cli(patchset, ['--offline', 'status', '--deep', '--patches-dir', patchset, '--fork-dir', upstream]);
		expect(stDeep.exitCode, stDeep.stdout + stDeep.stderr).toBe(0);

		const fresh = cli(patchset, ['--offline', 'load', '--fresh', '--patches-dir', patchset, '--fork-dir', upstream]);
		expect(fresh.exitCode, fresh.stderr).toBe(0);
		expect(readFileSync(join(sub, 'util.ts'), 'utf8')).toContain('extraVal = 2');
	});
});
