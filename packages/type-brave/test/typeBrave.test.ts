import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { projectTypeProblems } from '@codkit/type-api';
import {
	BRAVE_ORIGIN_DECOMMERCIALIZE_ARGS,
	configSchema,
	detectUnlistedPatchDirs,
	effectiveGnArgs,
	extractBraveGuardTestIds,
	extractPatchTargetPath,
	parseRepositoriesCfg,
	planBraveBrandingBatch,
	projectType,
	projectTypeFor,
	renderBraveChromeVersion
} from '../src/index.ts';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const WRITE_ARGS_SCRIPT = join(packageRoot, 'bin', 'write-args-gn.mjs');
const BRAVE_GCLIENT_SCRIPT = join(packageRoot, 'bin', 'brave-gclient-sync.mjs');

const SHA_A = '1'.repeat(40);
const SHA_B = '2'.repeat(40);

describe('@codkit/type-brave contract & configSchema', () => {
	it('passes projectTypeProblems and declares upstreamBase', () => {
		expect(projectTypeProblems(projectType)).toEqual([]);
		expect(projectType.id).toBe('brave');
		expect(projectType.upstreamBase).toBeDefined();
		expect(typeof projectType.upstreamBase?.plan).toBe('function');
	});

	it('validates BraveTypeConfig, auto-includes //brave, and refuses reserved ownRoot', () => {
		const parsed = configSchema.parse({
			ownRoot: 'vibevm',
			brave: { tag: 'v1.89.132', sha: SHA_A },
			patchedRepos: ['//v8'],
			shadowRoot: 'chromium_src',
			maxTouchedUpstreamFiles: 25
		});
		expect(parsed.originProfile).toBe(true);
		expect(parsed.brave.dir).toBe('brave');
		expect(parsed.brave.applyVersionUpdate).toBe(true);

		const configured = projectTypeFor(parsed);
		expect(configured.layout.patchedRepos).toEqual(['//', '//brave', '//v8']);
		expect(configured.layout.protectNestedGitRepos).toBe(true);
		expect(configured.layout.maxTouchedUpstreamFiles).toBe(25);
		expect(configured.layout.ownRootProblem('brave')).toContain('reserved');
		expect(configured.layout.ownRootProblem('chrome')).toContain('reserved');
		expect(configured.layout.ownRootProblem('vibevm')).toBeNull();
		expect(configured.licensing?.upstreamLicenceFiles).toEqual([
			{ path: 'LICENSE', component: 'chromium' },
			{ path: 'brave/LICENSE', component: 'brave-core' }
		]);
	});
});

describe('Brave pure-Git parsers and helpers', () => {
	it('parses patches/.repositories.cfg and rejects duplicates or unsafe entries', () => {
		expect(parseRepositoriesCfg('# comment\n//\n//v8\n//third_party/ffmpeg\n')).toEqual(['//', '//v8', '//third_party/ffmpeg']);
		expect(() => parseRepositoriesCfg('//\n//\n')).toThrow(/duplicate/);
		expect(() => parseRepositoriesCfg('v8\n')).toThrow(/invalid repository prefix/);
		expect(() => parseRepositoriesCfg('//../evil\n')).toThrow(/invalid repository prefix/);
	});

	it('extracts target paths from modify, add, delete, C-quoted, and timestamped patches', () => {
		const modify = Buffer.from(
			'--- a/chrome/browser/about_flags.cc\t2026-01-01\n+++ b/chrome/browser/about_flags.cc\t2026-01-01\n@@ -1 +1 @@\n-a\n+b\n'
		);
		expect(extractPatchTargetPath(modify, 'mod')).toBe('chrome/browser/about_flags.cc');

		const add = Buffer.from('--- /dev/null\n+++ b/chrome/new_file.cc\n@@ -0,0 +1 @@\n+hello\n');
		expect(extractPatchTargetPath(add, 'add')).toBe('chrome/new_file.cc');

		const del = Buffer.from('--- a/chrome/old_file.cc\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n');
		expect(extractPatchTargetPath(del, 'del')).toBe('chrome/old_file.cc');

		const quoted = Buffer.from('--- "a/chrome/dir with space/f.cc"\n+++ "b/chrome/dir with space/f.cc"\n@@ -1 +1 @@\n-a\n+b\n');
		expect(extractPatchTargetPath(quoted, 'quoted')).toBe('chrome/dir with space/f.cc');

		const multi = Buffer.from('--- a/a.cc\n+++ b/a.cc\n@@ -1 +1 @@\n-1\n+2\n--- a/b.cc\n+++ b/b.cc\n@@ -1 +1 @@\n-1\n+2\n');
		expect(() => extractPatchTargetPath(multi, 'multi')).toThrow(/multi-file/);
	});

	it('detects unlisted patch directories missing from .repositories.cfg', () => {
		const unlisted = detectUnlistedPatchDirs(
			[
				'patches/.repositories.cfg',
				'patches/chrome-browser-about_flags.cc.patch',
				'patches/v8/src-foo.cc.patch',
				'patches/third_party/tflite/src/dead.patch'
			],
			['//', '//v8']
		);
		expect(unlisted).toEqual([{ dir: 'patches/third_party/tflite/src', count: 1 }]);
	});

	it('renders numeric chrome/VERSION preserving Chromium MAJOR and Brave MINOR/BUILD/PATCH', () => {
		const out = renderBraveChromeVersion('MAJOR=160\nMINOR=0\nBUILD=8195\nPATCH=60\n', '1.89.132');
		expect(out).not.toBeNull();
		expect(Buffer.from(out!).toString('utf8')).toBe('MAJOR=160\nMINOR=1\nBUILD=89\nPATCH=132\n');
	});
});

describe('Origin GN preset, build scripts, guard tests, and advisory readers', () => {
	it('merges BRAVE_ORIGIN_DECOMMERCIALIZE_ARGS under user gn.args and writes deterministic args.gn', () => {
		const cfg = configSchema.parse({
			ownRoot: 'vibevm',
			brave: { tag: 'v1.89.132', sha: SHA_A },
			gn: { outDir: 'out/Release', args: { is_debug: false, enable_tor: true } }
		});
		const merged = effectiveGnArgs(cfg);
		expect(merged['is_brave_origin_branded']).toBe(true);
		expect(merged['enable_brave_rewards']).toBe(false);
		expect(merged['enable_tor']).toBe(true);
		expect(merged['is_debug']).toBe(false);
		expect(Object.keys(BRAVE_ORIGIN_DECOMMERCIALIZE_ARGS).length).toBeGreaterThanOrEqual(17);

		const dir = mkdtempSync(join(tmpdir(), 'type-brave-args-'));
		try {
			const first = spawnSync(
				process.execPath,
				[WRITE_ARGS_SCRIPT, '--tree-dir', dir, '--out-dir', 'out/Release', '--args-json', JSON.stringify(merged)],
				{ encoding: 'utf8' }
			);
			expect(first.status).toBe(0);
			expect(first.stdout).toContain('args.gn updated:');
			const written = readFileSync(join(dir, 'out', 'Release', 'args.gn'), 'utf8');
			expect(written).toContain('is_brave_origin_branded = true');
			expect(written).toContain('enable_brave_rewards = false');
			expect(written).toContain('enable_tor = true');
			expect(written).toContain('is_debug = false');

			const second = spawnSync(
				process.execPath,
				[WRITE_ARGS_SCRIPT, '--tree-dir', dir, '--out-dir', 'out/Release', '--args-json', JSON.stringify(merged)],
				{ encoding: 'utf8' }
			);
			expect(second.status).toBe(0);
			expect(second.stdout).toContain('args.gn up to date:');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('renders two-solution managed: False .gclient for src and src/brave', () => {
		const res = spawnSync(
			process.execPath,
			[
				BRAVE_GCLIENT_SCRIPT,
				'--tree-dir',
				'/tmp/src',
				'--brave-dir',
				'brave',
				'--custom-vars-json',
				JSON.stringify({ checkout_pgo_profiles: false }),
				'--dry-run'
			],
			{ encoding: 'utf8' }
		);
		expect(res.status).toBe(0);
		expect(res.stdout).toContain('"name": "src"');
		expect(res.stdout).toContain('"name": "src/brave"');
		expect(res.stdout).toContain('"managed": False');
		expect(res.stdout).toContain('"checkout_pgo_profiles": false');
	});

	it('extracts multi-language guard-test IDs and exposes 8 advisory readers', () => {
		const ids = extractBraveGuardTestIds(['a_unittest.cc', 'b_test.py', 'c.test.ts'], (path) => {
			if (path === 'a_unittest.cc') return 'TEST(CK_embed_001, Works) {} // codkit-guard: CK-brave-002';
			if (path === 'b_test.py') return 'def test_CK_net_003(): pass';
			return "it('CK-ui-004', () => {});";
		});
		expect(ids).toEqual(['CK-brave-002', 'CK-embed-001', 'CK-net-003', 'CK-ui-004']);

		const configured = projectTypeFor(configSchema.parse({ ownRoot: 'vibevm', brave: { tag: 'v1.89.132', sha: SHA_B } }));
		expect(configured.advisory?.readers.map((reader) => reader.id)).toEqual([
			'chrome-version',
			'v8-revision',
			'clang-revision',
			'rust-revision',
			'brave-version',
			'brave-origin-flags',
			'brave-repositories-cfg',
			'brave-network-endpoints'
		]);
	});

	it('exposes brand-images, gen-brand, guard.brand.* extraction, and upstreamBase.withLayerRef', () => {
		const configured = projectTypeFor(configSchema.parse({ ownRoot: 'vibevm', brave: { tag: 'v1.89.132', sha: SHA_A } }));
		expect(configured.capabilities.has('brand-images')).toBe(true);
		expect(configured.capabilities.has('gen-brand')).toBe(true);
		expect(configured.brandImages?.targets.some((t) => t.path.startsWith('brave/app/theme/brave_origin/'))).toBe(true);
		expect(configured.brandImages?.targets.some((t) => t.path === 'chrome/app/theme/chromium/win/chromium.ico')).toBe(true);

		const graft = configured.generators.brandGraft?.('vibevm');
		expect(graft?.module.path).toBe('delta/own/brand/brand_config.h');
		expect(graft?.module.text).toContain('BrandThemePalette');
		expect(graft?.guard?.path).toBe('delta/own/brand/brand_leftovers_unittest.cc');

		const brandIds = extractBraveGuardTestIds(['brand_leftovers_unittest.cc'], () => graft?.guard?.text ?? '');
		expect(brandIds).toEqual(['guard.brand.filetype', 'guard.brand.icon', 'guard.brand.icon-mono', 'guard.brand.wordmark']);

		const shifted = configured.upstreamBase?.withLayerRef?.({
			treeDir: '/tmp/fake-src',
			ref: 'v1.90.10',
			resolveGitCommit: (repoDir, ref) => (repoDir.endsWith('/brave') && ref === 'v1.90.10' ? SHA_B : null)
		});
		expect(shifted).toBeDefined();
		expect(shifted?.id).toBe('brave');
		expect(
			shifted?.upstreamBase?.verifyTree?.({
				treeDir: '/tmp/fake-src',
				rawPinSha: SHA_A,
				readGitFile: (_dir, ref, path) =>
					ref === SHA_B && path === 'package.json'
						? Buffer.from(JSON.stringify({ version: '1.90.10', config: { projects: { chrome: { tag: '160.0.8195.60' } } } }))
						: ref === SHA_A && path === 'chrome/VERSION'
							? Buffer.from('MAJOR=160\nMINOR=0\nBUILD=8195\nPATCH=60\n')
							: ref === SHA_B && path === 'patches/.repositories.cfg'
								? Buffer.from('//\n')
								: null,
				listGitTree: () => []
			})
		).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'brave-core commit', ok: true })]));
	});

	it('protects CIPD/GCS dirs from sibling .gclient_entries and writes gn.imports before sorted args', () => {
		const root = mkdtempSync(join(tmpdir(), 'codkit-brave-gclient-'));
		try {
			const src = join(root, 'src');
			mkdirSync(src, { recursive: true });
			writeFileSync(
				join(root, '.gclient_entries'),
				[
					'entries = {',
					"  'src': 'https://chromium.googlesource.com/chromium/src.git',",
					"  'src/third_party/llvm-build/Release+Asserts:Linux_x64/clang.tar.xz': 'gs://bucket/clang',",
					"  'src/third_party/rust-toolchain:Linux_x64/rust.tar.xz': 'gs://bucket/rust',",
					"  'src/buildtools/linux64:gn/gn/linux-amd64': 'https://cipd/gn',",
					'}'
				].join('\n'),
				'utf8'
			);
			const configured = projectTypeFor(
				configSchema.parse({
					ownRoot: 'vibevm',
					brave: { tag: 'v1.101.68', sha: SHA_A },
					gn: {
						outDir: 'out/Release',
						imports: ['//brave/build/args/brave_defaults.gni', '//brave/build/args/brave_origin/branding_defaults.gni'],
						args: { safe_browsing_mode: 1, safebrowsing_api_endpoint: '' }
					}
				})
			);
			expect(configured.layout.extraCleanupWhitelist?.(src)).toEqual([
				'/buildtools/linux64/',
				'/third_party/llvm-build/Release+Asserts/',
				'/third_party/rust-toolchain/'
			]);
			expect(BRAVE_ORIGIN_DECOMMERCIALIZE_ARGS['enable_brave_vpn_v1']).toBe(false);
			expect(BRAVE_ORIGIN_DECOMMERCIALIZE_ARGS['enable_brave_vpn_v2']).toBe(false);

			const run = spawnSync(
				process.execPath,
				[
					WRITE_ARGS_SCRIPT,
					'--tree-dir',
					src,
					'--out-dir',
					'out/Release',
					'--imports-json',
					JSON.stringify(['//brave/build/args/brave_defaults.gni']),
					'--args-json',
					JSON.stringify({ is_debug: false, safe_browsing_mode: 1 })
				],
				{ encoding: 'utf8' }
			);
			expect(run.status).toBe(0);
			const written = readFileSync(join(src, 'out', 'Release', 'args.gn'), 'utf8');
			expect(written).toContain('import("//brave/build/args/brave_defaults.gni")\nis_debug = false\nsafe_browsing_mode = 1\n');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('plans pure-Git Brave branding & l10n overlay batches and exposes maxTouchedSourceFiles', () => {
		const parsed = configSchema.parse({
			ownRoot: 'vibevm',
			brave: { tag: 'v1.101.68', sha: SHA_A },
			maxTouchedSourceFiles: 25
		});
		const configured = projectTypeFor(parsed);
		expect(configured.layout.maxTouchedSourceFiles).toBe(25);

		const braveBlobs = new Map<string, Uint8Array>([
			['app/resources/locale_settings_linux.grd', Buffer.from('<grit>brave linux</grit>')],
			['app/resources/brave_origin_strings_en-GB.xtb', Buffer.from('<translationbundle/>')],
			['app/brave_origin_strings.grd', Buffer.from('<grit>origin</grit>')],
			['app/theme/brave_origin/BRANDING', Buffer.from('PRODUCT_FULLNAME=Brave Origin\n')],
			['app/theme/default_100_percent/brave_origin/product_logo_name_48.png', Buffer.from('PNG1')],
			['build/chromium/resources/README.md', Buffer.from('ignore')],
			['build/chromium/resources/chrome/app/theme/default_100_percent/common/save_card.png', Buffer.from('PNG2')]
		]);
		const chromiumBlobs = new Map<string, Uint8Array>([
			['chrome/app/resources/locale_settings_linux.grd', Buffer.from('<grit><part file="extra.grdp"/></grit>')]
		]);
		const batch = planBraveBrandingBatch(
			parsed,
			{
				treeDir: '/tmp/src',
				rawPinSha: SHA_B,
				readGitFile: (dir, _ref, path) => (dir.endsWith('/brave') ? (braveBlobs.get(path) ?? null) : (chromiumBlobs.get(path) ?? null)),
				listGitTree: (_dir, _ref, prefix) =>
					[...braveBlobs.keys()].filter((p) => prefix === undefined || p === prefix || p.startsWith(`${prefix}/`)).sort()
			},
			'/tmp/src/brave'
		);
		expect(batch).not.toBeNull();
		expect(batch?.id).toBe('brave/branding-l10n');
		const targets = batch?.files.map((f) => f.targetPath) ?? [];
		expect(targets).toContain('chrome/app/resources/locale_settings_linux.grd');
		expect(targets).toContain('chrome/app/resources/brave_origin_strings_en-GB.xtb');
		expect(targets).toContain('chrome/app/brave_origin_strings.grd');
		expect(targets).toContain('chrome/app/theme/brave_origin/BRANDING');
		expect(targets).toContain('components/resources/default_100_percent/chromium/product_logo.png');
		expect(targets).toContain('chrome/app/theme/default_100_percent/common/save_card.png');
		expect(targets).not.toContain('README.md');
	});
});
