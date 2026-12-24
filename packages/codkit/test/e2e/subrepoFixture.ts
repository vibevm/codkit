// Shared multi-repo Chromium-shaped fixture helpers for Phase 2 E2E tests.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { parseBaseConfig, serializeBaseConfig } from '../../src/lib/configFile.ts';
import { parseOwnManifest, serializeOwnManifest } from '../../src/lib/layers/ownManifest.ts';
import { runCli } from '../support/cliFixture.ts';

export const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: 'Test Author',
	GIT_AUTHOR_EMAIL: 'author@example.invalid',
	GIT_COMMITTER_NAME: 'Test Author',
	GIT_COMMITTER_EMAIL: 'author@example.invalid',
	GIT_AUTHOR_DATE: '2026-12-15T12:00:00Z',
	GIT_COMMITTER_DATE: '2026-12-15T12:00:00Z'
};

export function gitIn(cwd: string, args: string[], env: NodeJS.ProcessEnv = GIT_ENV): string {
	const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
	expect(result.status, `git ${args.join(' ')} in ${cwd}: ${result.stderr}`).toBe(0);
	return result.stdout.trim();
}

export type MultiRepoFixture = {
	readonly root: string;
	readonly src: string;
	readonly v8: string;
	readonly outer: string;
	readonly inner: string;
	readonly dormant1: string;
	readonly dormant2: string;
	readonly patchset: string;
	readonly anchorSha: string;
	readonly srcPinSha: string;
	readonly v8PinSha: string;
	readonly innerPinSha: string;
	readonly pinDate: string;
};

export function createMultiRepoFixture(temps: string[]): MultiRepoFixture {
	const root = mkdtempSync(join(tmpdir(), 'codkit-subrepo-e2e-'));
	temps.push(root);
	const src = join(root, 'src');
	const v8 = join(src, 'v8');
	const outer = join(src, 'third_party', 'outer');
	const inner = join(outer, 'inner');
	const dormant1 = join(src, 'third_party', 'dormant1');
	const dormant2 = join(src, 'third_party', 'dormant2');
	const patchset = join(root, 'patchset');

	for (const dir of [v8, inner, dormant1, dormant2, join(patchset, 'delta', 'own', 'core'), join(patchset, 'delta', 'own', 'tests')]) {
		mkdirSync(dir, { recursive: true });
	}

	// 1. Nested 2-level child: third_party/outer/inner (linked .git pointer file!)
	const linkedInnerGit = join(root, 'linked-inner.git');
	gitIn(inner, ['init', '-b', 'main', '--separate-git-dir', linkedInnerGit]);
	writeFileSync(join(inner, 'leaf.cc'), 'int kLeaf = 1;\n');
	gitIn(inner, ['add', 'leaf.cc']);
	gitIn(inner, ['commit', '-m', 'init inner']);
	const innerPinSha = gitIn(inner, ['rev-parse', 'HEAD']);

	gitIn(outer, ['init', '-b', 'main']);
	writeFileSync(join(outer, 'mid.cc'), 'int kMid = 1;\n');
	gitIn(outer, ['add', 'mid.cc']);
	gitIn(outer, ['update-index', '--add', '--cacheinfo', `160000,${innerPinSha},inner`]);
	gitIn(outer, ['commit', '-m', 'init outer']);
	const outerPinSha = gitIn(outer, ['rev-parse', 'HEAD']);

	// 2. Primary patched child: v8
	gitIn(v8, ['init', '-b', 'main']);
	writeFileSync(join(v8, 'foo.cc'), '// header\nint kV8Base = 1;\nint kV8Tail = 2;\n');
	gitIn(v8, ['add', 'foo.cc']);
	gitIn(v8, ['commit', '-m', 'init v8']);
	const v8PinSha = gitIn(v8, ['rev-parse', 'HEAD']);

	// 3. Two dormant DEPS children (dormant1 is gitignored by src just like Chromium's 44 ignored gitlinks)
	gitIn(dormant1, ['init', '-b', 'main']);
	writeFileSync(join(dormant1, 'bar.cc'), '// dormant1\nint kDormant1 = 1;\n');
	gitIn(dormant1, ['add', 'bar.cc']);
	gitIn(dormant1, ['commit', '-m', 'init dormant1']);
	const dormant1Sha = gitIn(dormant1, ['rev-parse', 'HEAD']);

	gitIn(dormant2, ['init', '-b', 'main']);
	writeFileSync(join(dormant2, 'baz.cc'), '// dormant2\nint kDormant2 = 1;\n');
	gitIn(dormant2, ['add', 'baz.cc']);
	gitIn(dormant2, ['commit', '-m', 'init dormant2']);
	const dormant2Sha = gitIn(dormant2, ['rev-parse', 'HEAD']);

	// 4. Root Chromium-shaped src repo with gclient's diff.ignoreSubmodules=dirty
	gitIn(src, ['init', '-b', 'main']);
	gitIn(src, ['config', 'diff.ignoreSubmodules', 'dirty']);
	mkdirSync(join(src, 'chrome', 'common'), { recursive: true });
	writeFileSync(join(src, 'chrome', 'VERSION'), 'MAJOR=160\nMINOR=0\nBUILD=8195\nPATCH=60\n');
	writeFileSync(join(src, 'DEPS'), 'vars = {}\ndeps = {}\n');
	writeFileSync(join(src, '.gn'), 'buildconfig = "//build/config/BUILDCONFIG.gn"\n');
	writeFileSync(join(src, 'BUILD.gn'), 'group("root") {}\n');
	writeFileSync(join(src, '.gitignore'), '/third_party/dormant1/\n/chrome/common/ignored_tracked.cc\n');
	writeFileSync(join(src, 'chrome', 'common', 'root.cc'), '// root\nint kRoot = 1;\n');
	writeFileSync(join(src, 'chrome', 'common', 'ignored_tracked.cc'), '// ignored but tracked\n');
	gitIn(src, ['add', 'chrome/VERSION', 'DEPS', '.gn', 'BUILD.gn', '.gitignore', 'chrome/common/root.cc']);
	gitIn(src, ['add', '-f', 'chrome/common/ignored_tracked.cc']);
	gitIn(src, ['commit', '-m', 'upstream anchor']);
	const anchorSha = gitIn(src, ['rev-parse', 'HEAD']);

	gitIn(src, ['update-index', '--add', '--cacheinfo', `160000,${v8PinSha},v8`]);
	gitIn(src, ['update-index', '--add', '--cacheinfo', `160000,${outerPinSha},third_party/outer`]);
	gitIn(src, ['update-index', '--add', '--cacheinfo', `160000,${dormant1Sha},third_party/dormant1`]);
	gitIn(src, ['update-index', '--add', '--cacheinfo', `160000,${dormant2Sha},third_party/dormant2`]);
	gitIn(src, ['commit', '-m', 'pin 160.0.8195.60']);
	const srcPinSha = gitIn(src, ['rev-parse', 'HEAD']);
	const pinDate = gitIn(src, ['show', '-s', '--format=%cs', srcPinSha]);
	gitIn(src, ['tag', '160.0.8195.60', srcPinSha]);

	// 5. Patchset repo with @codkit/type-chromium declaring patchedRepos: ["//v8", "//third_party/outer/inner"]
	const cfg = parseBaseConfig(
		{
			codkitConfig: 4,
			discipline: 'minimal-intervention@1',
			pin: { tag: '160.0.8195.60', sha: srcPinSha, date: pinDate },
			upstreamAnchorCommit: anchorSha,
			type: 'chromium',
			typeConfig: {
				ownRoot: 'vibevm',
				patchedRepos: ['//v8', '//third_party/outer/inner'],
				maxTouchedUpstreamFiles: 25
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
						id: 'CK-embed-001',
						layer: 'own',
						type: 'extend',
						category: 'own',
						owner: 'browser-core',
						reason: 'multi-repo own unit',
						link: 'none',
						cause: 'none',
						pin: `160.0.8195.60@${srcPinSha}`,
						contractTests: ['CK-v8-001', 'CK-embed-002', 'CK-embed-003'],
						roots: ['core/', 'tests/']
					}
				],
				serviceOverrides: []
			})
		),
		'utf8'
	);
	writeFileSync(
		join(patchset, 'delta', 'owners.json'),
		JSON.stringify(
			{
				codkitOwners: 1,
				owners: {
					'browser-core': {
						contact: 'browser-core@example.invalid',
						paths: ['chrome/**', 'v8/**', 'third_party/**']
					}
				}
			},
			null,
			2
		) + '\n',
		'utf8'
	);
	writeFileSync(join(patchset, 'delta', 'own', 'core', 'embed.cc'), 'int kEmbed = 1;\n');
	writeFileSync(
		join(patchset, 'delta', 'own', 'tests', 'embed_unittest.cc'),
		[
			'TEST_F(EmbedTest, CK_v8_001) { EXPECT_TRUE(true); }',
			'TEST_F(EmbedTest, CK_embed_002) { EXPECT_TRUE(true); }',
			'TEST_F(EmbedTest, CK_embed_003) { EXPECT_TRUE(true); }',
			''
		].join('\n')
	);
	writeFileSync(join(patchset, '.gitignore'), '.codkit/\ncodkit.local.json\n');
	gitIn(patchset, ['init', '-b', 'main']);
	gitIn(patchset, ['config', 'user.name', 'Test Author']);
	gitIn(patchset, ['config', 'user.email', 'author@example.invalid']);
	gitIn(patchset, ['add', '-A']);
	gitIn(patchset, ['commit', '-m', 'init multi-repo patchset']);

	return { root, src, v8, outer, inner, dormant1, dormant2, patchset, anchorSha, srcPinSha, v8PinSha, innerPinSha, pinDate };
}

export function cli(cwd: string, args: string[]): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } {
	const res = runCli(cwd, args, {
		GIT_AUTHOR_NAME: 'Test Author',
		GIT_AUTHOR_EMAIL: 'author@example.invalid',
		GIT_COMMITTER_NAME: 'Test Author',
		GIT_COMMITTER_EMAIL: 'author@example.invalid'
	});
	return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr };
}
