// unit: @codkit/type-chromium contract compliance, identity, layout, shadowRoot
// verification/explain, GN args & gclient helpers, advisory readers, and
// multi-language guard-test extraction.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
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
});
