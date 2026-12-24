// unit: @codkit/type-chromium contract compliance, identity, layout, shadowRoot
// verification/explain, GN args & gclient helpers, advisory readers, and
// multi-language guard-test extraction.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { projectTypeProblems } from '@codkit/type-api';
import {
	advisory,
	configSchema,
	extractChromiumGuardTestIds,
	identity,
	ownRootProblem,
	parseChromeVersion,
	projectType,
	projectTypeFor
} from '../src/index.ts';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const writeArgsScript = join(packageRoot, 'bin', 'write-args-gn.mjs');
const gclientScript = join(packageRoot, 'bin', 'gclient-sync.mjs');

const temps: string[] = [];
afterAll(() => {
	for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('@codkit/type-chromium contract & identity', () => {
	it('passes projectTypeProblems both unconfigured and configured', () => {
		expect(projectTypeProblems(projectType)).toEqual([]);
		const configured = projectTypeFor(
			configSchema.parse({
				ownRoot: 'vibevm',
				shadowRoot: 'chromium_src',
				maxTouchedUpstreamFiles: 25,
				gn: {
					outDir: 'out/Release',
					args: { is_debug: false, is_component_build: false, target_cpu: 'x64' },
					targets: ['chrome'],
					cycleGates: ['//vibevm:vibevm_unittests']
				}
			})
		);
		expect(projectTypeProblems(configured)).toEqual([]);
		expect(configured.layout.protectNestedGitRepos).toBe(true);
		expect(configured.layout.maxTouchedUpstreamFiles).toBe(25);
		expect(configured.build.ownTests('vibevm')?.args).toEqual(['-C', 'out/Release', '//vibevm:vibevm_unittests']);
	});

	it('validates 4-part Chromium tags and chrome/VERSION fingerprints', () => {
		expect(identity.tagPattern.test('160.0.8195.60')).toBe(true);
		expect(identity.tagPattern.test('1.149.0')).toBe(false);
		expect(parseChromeVersion('MAJOR=160\nMINOR=0\nBUILD=8195\nPATCH=60\n')).toBe('160.0.8195.60');
		expect(parseChromeVersion('MAJOR=160\n')).toBeNull();
		const versionFp = identity.fingerprints.find((fp) => fp.path === 'chrome/VERSION');
		expect(versionFp?.contentProblem?.(new Map([['chrome/VERSION', 'MAJOR=160\nMINOR=0\nBUILD=8195\nPATCH=60\n']]))).toBeNull();
		expect(versionFp?.contentProblem?.(new Map([['chrome/VERSION', 'broken']]))).not.toBeNull();
	});

	it('refuses reserved upstream top-level directories for ownRoot', () => {
		expect(ownRootProblem('vibevm')).toBeNull();
		expect(ownRootProblem('brand/embed')).toBeNull();
		expect(ownRootProblem('chrome')).not.toBeNull();
		expect(ownRootProblem('chrome/vibevm')).not.toBeNull();
		expect(ownRootProblem('out')).not.toBeNull();
		expect(ownRootProblem('../escape')).not.toBeNull();
	});
});

describe('shadowRoot verifyOwn and explainPath', () => {
	it('flags orphan shadow overrides and patch collisions, and reports shadow-override in explain', () => {
		const configured = projectTypeFor(configSchema.parse({ ownRoot: 'vibevm', shadowRoot: 'chromium_src' }));
		const problems = configured.layers.verifyOwn?.({
			ownFiles: [
				'chromium_src/chrome/browser/a.cc',
				'chromium_src/chrome/browser/missing.cc',
				'chromium_src/chrome/browser/both.cc',
				'core/init.cc'
			],
			upstreamExists: (path) => path === 'chrome/browser/a.cc' || path === 'chrome/browser/both.cc',
			patchedTargets: new Set(['chrome/browser/both.cc'])
		});
		expect(problems).toHaveLength(2);
		expect(problems?.some((p) => p.detail.includes('missing.cc') && p.detail.includes('does not exist'))).toBe(true);
		expect(problems?.some((p) => p.detail.includes('both.cc') && p.detail.includes('collides'))).toBe(true);

		const explained = configured.layers.explainPath?.({
			path: 'chrome/browser/a.cc',
			ownFiles: ['chromium_src/chrome/browser/a.cc'],
			ownRoot: 'vibevm'
		});
		expect(explained).toHaveLength(1);
		expect(explained?.[0]?.layer).toBe('shadow-override');
		expect(explained?.[0]?.artifact).toBe('delta/own/chromium_src/chrome/browser/a.cc');
	});
});

describe('multi-language guard-test extraction and advisory readers', () => {
	it('extracts IDs from GoogleTest C++, Python unittest, and TS/JS without reading binary files', () => {
		const readLog: string[] = [];
		const files: Record<string, string> = {
			'tests/embed_unittest.cc': [
				'TEST_F(VibeEmbedTest, CK_embed_001) {}',
				'IN_PROC_BROWSER_TEST_F(CK_chrome_1004, LaunchSmoke) {}',
				'// codkit-guard: CK-privacy-042'
			].join('\n'),
			'tests/check_deps.py': 'def test_CK_build_007():\n    pass\n# codkit-guard: CK-v8-009\n',
			'tests/ui.test.ts': "describe('CK-ui-012', () => { it('works', () => {}); });\n",
			'assets/icon.png': 'BINARY'
		};
		const ids = extractChromiumGuardTestIds(Object.keys(files), (rel) => {
			readLog.push(rel);
			return files[rel] ?? null;
		});
		expect(ids).toEqual(['CK-build-007', 'CK-chrome-1004', 'CK-embed-001', 'CK-privacy-042', 'CK-ui-012', 'CK-v8-009']);
		expect(readLog).not.toContain('assets/icon.png');
	});

	it('extracts guard.brand.* IDs and exposes brand-images and gen-brand capabilities', () => {
		expect(projectType.capabilities.has('brand-images')).toBe(true);
		expect(projectType.capabilities.has('gen-brand')).toBe(true);
		expect(projectType.brandImages?.targets.some((t) => t.path === 'chrome/app/theme/chromium/win/chromium.ico')).toBe(true);
		expect(projectType.brandImages?.targets.some((t) => t.path === 'chrome/app/theme/chromium/product_logo.svg')).toBe(true);
		expect(projectType.brandImages?.familyNotes.some((note) => note.includes('Assets.car'))).toBe(true);

		const graft = projectType.generators.brandGraft?.('vibevm');
		expect(graft?.module.path).toBe('delta/own/brand/brand_config.h');
		expect(graft?.module.text).toContain('BrandThemePalette');
		expect(graft?.module.text).toContain('ThemeScheme::kDark');
		expect(graft?.module.text).toContain('ThemeScheme::kLight');
		expect(graft?.guard?.path).toBe('delta/own/brand/brand_leftovers_unittest.cc');

		const brandIds = extractChromiumGuardTestIds(['brand_leftovers_unittest.cc', 'check_brand.py', 'brand.test.ts'], (rel) => {
			if (rel === 'brand_leftovers_unittest.cc') return graft?.guard?.text ?? '';
			if (rel === 'check_brand.py') return 'def test_guard_brand_wordmark():\n    pass\n';
			return "suite('guard.brand.filetype', () => {});\n";
		});
		expect(brandIds).toEqual(['guard.brand.filetype', 'guard.brand.icon', 'guard.brand.icon-mono', 'guard.brand.wordmark']);
	});

	it('reads chrome-version, v8-revision, clang-revision and rust-revision advisories', () => {
		const map = new Map<string, string | null>([
			['chrome/VERSION', 'MAJOR=160\nMINOR=0\nBUILD=8195\nPATCH=60\n'],
			['DEPS', "vars = {\n  'v8_revision': 'abcdef1234567890',\n}\n"],
			['tools/clang/scripts/update.py', "CLANG_REVISION = 'llvmorg-21-init-1234-g5678'\n"],
			['tools/rust/update_rust.py', "RUST_REVISION = 'aabbccddeeff'\n"]
		]);
		const values = Object.fromEntries(advisory.readers.map((reader) => [reader.id, reader.read(map)]));
		expect(values).toEqual({
			'chrome-version': '160.0.8195.60',
			'v8-revision': 'abcdef1234567890',
			'clang-revision': 'llvmorg-21-init-1234-g5678',
			'rust-revision': 'aabbccddeeff'
		});
	});
});

describe('bin helpers: write-args-gn and gclient-sync', () => {
	it('writes args.gn atomically and preserves mtime on unchanged re-run', () => {
		const root = mkdtempSync(join(tmpdir(), 'codkit-chromium-args-'));
		temps.push(root);
		const first = spawnSync(
			process.execPath,
			[
				writeArgsScript,
				'--tree-dir',
				root,
				'--out-dir',
				'out/Default',
				'--args-json',
				JSON.stringify({ z_flag: true, a_flag: 'hello', num_flag: 42 })
			],
			{ encoding: 'utf8' }
		);
		expect(first.status).toBe(0);
		expect(first.stdout).toContain('args.gn updated');
		const argsPath = join(root, 'out', 'Default', 'args.gn');
		const content = readFileSync(argsPath, 'utf8');
		expect(content).toContain('a_flag = "hello"\nnum_flag = 42\nz_flag = true\n');
		const mtime1 = statSync(argsPath).mtimeMs;

		const second = spawnSync(
			process.execPath,
			[
				writeArgsScript,
				'--tree-dir',
				root,
				'--out-dir',
				'out/Default',
				'--args-json',
				JSON.stringify({ num_flag: 42, z_flag: true, a_flag: 'hello' })
			],
			{ encoding: 'utf8' }
		);
		expect(second.status).toBe(0);
		expect(second.stdout).toContain('args.gn up to date');
		expect(statSync(argsPath).mtimeMs).toBe(mtime1);
	});

	it('renders deterministic .gclient with managed: False and sorted custom_vars in --dry-run mode', () => {
		const root = mkdtempSync(join(tmpdir(), 'codkit-chromium-gclient-'));
		temps.push(root);
		const out = spawnSync(
			process.execPath,
			[
				gclientScript,
				'--tree-dir',
				join(root, 'src'),
				'--custom-vars-json',
				JSON.stringify({ checkout_pgo_profiles: false, checkout_android: false }),
				'--dry-run'
			],
			{ encoding: 'utf8' }
		);
		expect(out.status).toBe(0);
		expect(out.stdout).toContain('"name": "src"');
		expect(out.stdout).toContain('"managed": False');
		expect(out.stdout.indexOf('checkout_android')).toBeLessThan(out.stdout.indexOf('checkout_pgo_profiles'));
	});

	it('normalizes patchedRepos, strips // in --detach-repo, ignores empty mountpoints, and refuses saved-by-gclient-*', () => {
		const configured = projectTypeFor({
			ownRoot: 'vibevm',
			patchedRepos: ['//third_party/skia', '//v8', '//v8']
		});
		expect(configured.layout.patchedRepos).toEqual(['//', '//third_party/skia', '//v8']);
		const syncCmd = configured.build.install[0];
		expect(syncCmd?.args).toContain('--detach-repo');
		expect(syncCmd?.args).toContain('v8');
		expect(syncCmd?.args).toContain('third_party/skia');
		expect(syncCmd?.args).not.toContain('//v8');

		const root = mkdtempSync(join(tmpdir(), 'codkit-chromium-handshake-'));
		temps.push(root);
		const src = join(root, 'src');
		const child = join(src, 'v8');
		const emptyMount = join(src, 'third_party', 'uninit');
		mkdirSync(child, { recursive: true });
		mkdirSync(emptyMount, { recursive: true });
		const gitEnv = {
			...process.env,
			GIT_AUTHOR_NAME: 'Test',
			GIT_AUTHOR_EMAIL: 't@example.invalid',
			GIT_COMMITTER_NAME: 'Test',
			GIT_COMMITTER_EMAIL: 't@example.invalid'
		};
		const gitIn = (cwd: string, args: string[]) => {
			const r = spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
			expect(r.status).toBe(0);
			return r.stdout.trim();
		};
		gitIn(child, ['init', '-b', 'main']);
		writeFileSync(join(child, 'foo.cc'), 'int x = 1;\n');
		gitIn(child, ['add', 'foo.cc']);
		gitIn(child, ['commit', '-m', 'init v8']);
		const v8Sha = gitIn(child, ['rev-parse', 'HEAD']);

		gitIn(src, ['init', '-b', 'main']);
		writeFileSync(join(src, 'DEPS'), 'vars = {}\n');
		gitIn(src, ['add', 'DEPS']);
		gitIn(src, ['update-index', '--add', '--cacheinfo', `160000,${v8Sha},v8`]);
		gitIn(src, ['commit', '-m', 'init src']);

		// Clean check detaches both src and initialized child while ignoring empty mountpoint.
		const ok = spawnSync(
			process.execPath,
			[gclientScript, '--tree-dir', src, '--detach-repo', 'v8', '--detach-repo', 'third_party/uninit', '--check-only'],
			{ encoding: 'utf8' }
		);
		expect(ok.status).toBe(0);
		expect(gitIn(child, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('HEAD');

		// Creating saved-by-gclient-* in child must fail loudly.
		gitIn(child, ['branch', 'saved-by-gclient-deadbeef']);
		const bad = spawnSync(process.execPath, [gclientScript, '--tree-dir', src, '--detach-repo', 'v8', '--check-only'], {
			encoding: 'utf8'
		});
		expect(bad.status).not.toBe(0);
		expect(bad.stderr).toContain('saved-by-gclient-deadbeef');
	});

	it('protects non-Git CIPD/GCS dirs from sibling .gclient_entries via extraCleanupWhitelist', () => {
		const root = mkdtempSync(join(tmpdir(), 'codkit-chromium-gclient-entries-'));
		temps.push(root);
		const src = join(root, 'src');
		mkdirSync(src, { recursive: true });
		writeFileSync(
			join(root, '.gclient_entries'),
			[
				'entries = {',
				"  'src': 'https://chromium.googlesource.com/chromium/src.git',",
				"  'src/buildtools/linux64:gn/gn/linux-amd64': 'https://cipd/gn',",
				"  'src/third_party/llvm-build/Release+Asserts:clang.tar.xz': 'gs://clang',",
				"  'src/../escape': 'bad',",
				'}'
			].join('\n'),
			'utf8'
		);
		const configured = projectTypeFor(configSchema.parse({ ownRoot: 'vibevm' }));
		expect(configured.layout.extraCleanupWhitelist?.(src)).toEqual(['/buildtools/linux64/', '/third_party/llvm-build/Release+Asserts/']);
	});
});
