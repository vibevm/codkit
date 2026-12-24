// Shared real-Git Chromium + v8 + brave-core fixture for Phase 3 fork-over-fork E2E tests.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBaseConfig, serializeBaseConfig } from '../../src/lib/configFile.ts';
import { parseOwnManifest, serializeOwnManifest } from '../../src/lib/layers/ownManifest.ts';
import { cli, gitIn } from './subrepoFixture.ts';

export { cli, gitIn };

export type BraveFixture = {
	readonly root: string;
	readonly src: string;
	readonly v8: string;
	readonly brave: string;
	readonly patchset: string;
	readonly anchorSha: string;
	readonly srcPinSha: string;
	readonly v8PinSha: string;
	readonly braveAnchorSha: string;
	readonly bravePinSha: string;
	readonly pinDate: string;
};

const ABOUT_FLAGS_UPSTREAM = [
	'// Copyright Chromium Authors',
	'const char* kFlagsBanner = "chromium";',
	'int kFlagAlpha = 1;',
	'int kFlagBeta = 2;',
	'int kFlagGamma = 3;',
	'int kFlagDelta = 4;',
	'int kFlagEpsilon = 5;',
	'int kFlagZeta = 6;',
	'int kFlagOmega = 7;',
	''
].join('\n');

const ABOUT_FLAGS_BRAVE_PATCH = [
	'diff --git a/chrome/browser/about_flags.cc b/chrome/browser/about_flags.cc',
	'index 1111111..2222222 100644',
	'--- a/chrome/browser/about_flags.cc',
	'+++ b/chrome/browser/about_flags.cc',
	'@@ -1,4 +1,5 @@',
	' // Copyright Chromium Authors',
	'-const char* kFlagsBanner = "chromium";',
	'+const char* kFlagsBanner = "brave-upstream";',
	'+int kBraveInjected = 100;',
	' int kFlagAlpha = 1;',
	' int kFlagBeta = 2;',
	''
].join('\n');

const V8_FOO_UPSTREAM = ['// v8 upstream header', 'int kV8Base = 1;', 'int kV8Mid = 2;', 'int kV8Tail = 3;', ''].join('\n');

const V8_FOO_BRAVE_PATCH = [
	'diff --git a/foo.cc b/foo.cc',
	'index 1111111..2222222 100644',
	'--- a/foo.cc',
	'+++ b/foo.cc',
	'@@ -1,3 +1,4 @@',
	' // v8 upstream header',
	' int kV8Base = 1;',
	'+int kBraveV8Hook = 55;',
	' int kV8Mid = 2;',
	''
].join('\n');

const DEAD_TFLITE_PATCH = ['diff --git a/dead.cc b/dead.cc', '--- a/dead.cc', '+++ b/dead.cc', '@@ -1 +1 @@', '-old', '+new', ''].join(
	'\n'
);

export function createBraveFixture(temps: string[]): BraveFixture {
	const root = mkdtempSync(join(tmpdir(), 'codkit-brave-e2e-'));
	temps.push(root);
	const src = join(root, 'src');
	const v8 = join(src, 'v8');
	const brave = join(src, 'brave');
	const patchset = join(root, 'patchset');

	for (const dir of [
		v8,
		join(src, 'chrome', 'browser'),
		join(brave, 'patches', 'v8'),
		join(brave, 'patches', 'third_party', 'tflite', 'src'),
		join(brave, 'rewrite', 'chrome', 'browser'),
		join(brave, 'chromium_src', 'chrome', 'browser'),
		join(brave, 'browser', 'net'),
		join(brave, 'components', 'brave_origin', 'buildflags'),
		join(patchset, 'delta', 'own', 'core'),
		join(patchset, 'delta', 'own', 'tests')
	]) {
		mkdirSync(dir, { recursive: true });
	}

	// 1. v8 child repo (160000 gitlink in src)
	gitIn(v8, ['init', '-b', 'main']);
	writeFileSync(join(v8, 'foo.cc'), V8_FOO_UPSTREAM);
	gitIn(v8, ['add', 'foo.cc']);
	gitIn(v8, ['commit', '-m', 'init v8']);
	const v8PinSha = gitIn(v8, ['rev-parse', 'HEAD']);

	// 2. Chromium src repo with gitlink to v8 (NO gitlink to brave!)
	gitIn(src, ['init', '-b', 'main']);
	writeFileSync(join(src, 'LICENSE'), 'BSD-3-Clause Chromium Authors\n');
	writeFileSync(join(src, 'DEPS'), `vars = {\n  'v8_revision': '${v8PinSha}',\n}\n`);
	writeFileSync(join(src, '.gn'), 'buildconfig = "//build/config/BUILDCONFIG.gn"\n');
	writeFileSync(join(src, 'BUILD.gn'), 'group("root") {}\n');
	writeFileSync(join(src, 'chrome', 'VERSION'), 'MAJOR=160\nMINOR=0\nBUILD=8195\nPATCH=60\n');
	writeFileSync(join(src, 'chrome', 'browser', 'about_flags.cc'), ABOUT_FLAGS_UPSTREAM);
	gitIn(src, ['add', 'LICENSE', 'DEPS', '.gn', 'BUILD.gn', 'chrome/VERSION', 'chrome/browser/about_flags.cc']);
	gitIn(src, ['update-index', '--add', '--cacheinfo', `160000,${v8PinSha},v8`]);
	gitIn(src, ['commit', '-m', 'chromium 160.0.8195.60']);
	const anchorSha = gitIn(src, ['rev-parse', 'HEAD']);
	const srcPinSha = anchorSha;
	gitIn(src, ['tag', '160.0.8195.60', srcPinSha]);
	gitIn(src, ['config', 'diff.ignoreSubmodules', 'dirty']);
	const pinDate = gitIn(src, ['show', '-s', '--format=%cs', srcPinSha]);

	// 3. Excluded nested src/brave (brave-core) repository
	gitIn(brave, ['init', '-b', 'main']);
	writeFileSync(join(brave, 'LICENSE'), 'Mozilla Public License Version 2.0\n');
	writeFileSync(
		join(brave, 'package.json'),
		`${JSON.stringify({ name: 'brave-core', version: '1.89.132', config: { projects: { chrome: { tag: '160.0.8195.60' } } } }, null, 2)}\n`
	);
	writeFileSync(join(brave, 'patches', '.repositories.cfg'), '//\n//v8\n');
	writeFileSync(join(brave, 'patches', 'chrome-browser-about_flags.cc.patch'), ABOUT_FLAGS_BRAVE_PATCH);
	writeFileSync(join(brave, 'patches', 'v8', 'foo.cc.patch'), V8_FOO_BRAVE_PATCH);
	writeFileSync(join(brave, 'patches', 'third_party', 'tflite', 'src', 'dead.patch'), DEAD_TFLITE_PATCH);
	writeFileSync(join(brave, 'rewrite', 'chrome', 'browser', 'about_flags.cc.yaml'), 'rules: []\n');
	writeFileSync(join(brave, 'chromium_src', 'chrome', 'browser', 'about_flags.cc'), '// brave chromium_src shadow\n');
	writeFileSync(join(brave, 'browser', 'custom.cc'), '// brave custom source\nint kBraveCustom = 1;\nint kBraveTail = 2;\n');
	writeFileSync(
		join(brave, 'browser', 'net', 'brave_network_audit_allowed_lists.h'),
		'const char* kAllowed[] = { "https://componentupdater.brave.com/service/update2" };\n'
	);
	writeFileSync(
		join(brave, 'components', 'brave_origin', 'buildflags', 'buildflags.gni'),
		'declare_args() { is_brave_origin_branded = false }\n'
	);
	gitIn(brave, ['add', '.']);
	gitIn(brave, ['commit', '-m', 'brave-core v1.89.132']);
	const braveAnchorSha = gitIn(brave, ['rev-parse', 'HEAD']);
	const bravePinSha = braveAnchorSha;
	gitIn(brave, ['tag', 'v1.89.132', bravePinSha]);

	// Keep brave ignored in src before first load (matching real Chromium + brave-core checkouts).
	writeFileSync(join(src, '.git', 'info', 'exclude'), '/brave/\n');

	// 4. Patchset configured with type: "brave"
	const config = parseBaseConfig(
		{
			codkitConfig: 4,
			discipline: 'minimal-intervention@1',
			type: 'brave',
			upstreamAnchorCommit: anchorSha,
			pin: { tag: '160.0.8195.60', sha: srcPinSha, date: pinDate },
			typeConfig: {
				ownRoot: 'vibevm',
				shadowRoot: 'chromium_src',
				brave: {
					dir: 'brave',
					tag: 'v1.89.132',
					sha: bravePinSha,
					anchorCommit: braveAnchorSha,
					applyVersionUpdate: true
				},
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
	writeFileSync(join(patchset, 'codkit.json'), serializeBaseConfig(config), 'utf8');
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
						reason: 'fork-over-fork own unit',
						link: 'none',
						cause: 'none',
						pin: `160.0.8195.60@${srcPinSha}`,
						contractTests: ['CK-chrome-001', 'CK-v8-002', 'CK-brave-003'],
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
		`${JSON.stringify(
			{
				codkitOwners: 1,
				owners: {
					'browser-core': {
						contact: 'browser-core@example.invalid',
						paths: ['chrome/**', 'v8/**', 'brave/**']
					}
				}
			},
			null,
			2
		)}\n`,
		'utf8'
	);
	writeFileSync(join(patchset, 'delta', 'own', 'core', 'hello.cc'), 'namespace vibevm { int Hello() { return 1; } }\n');
	writeFileSync(
		join(patchset, 'delta', 'own', 'tests', 'browser_unittest.cc'),
		['TEST(CK_chrome_001, AboutFlags) {}', 'TEST(CK_v8_002, V8Hook) {}', 'TEST(CK_brave_003, BraveCustom) {}', ''].join('\n')
	);
	writeFileSync(join(patchset, '.gitignore'), '.codkit/\ncodkit.local.json\n');
	gitIn(patchset, ['init', '-b', 'main']);
	gitIn(patchset, ['config', 'user.name', 'Test Author']);
	gitIn(patchset, ['config', 'user.email', 'author@example.invalid']);
	gitIn(patchset, ['add', '-A']);
	gitIn(patchset, ['commit', '-m', 'init brave fork-over-fork patchset']);

	return {
		root,
		src,
		v8,
		brave,
		patchset,
		anchorSha,
		srcPinSha,
		v8PinSha,
		braveAnchorSha,
		bravePinSha,
		pinDate
	};
}
