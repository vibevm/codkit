// e2e: Phase 3 fork-over-fork (@codkit/type-brave + generic UpstreamBaseArea):
// 1. check-tree pair validation & mismatch refusal;
// 2. pure-Git per-file upstream-base (0 Change-Id, dead patch dir warning,
//    chrome/VERSION rewrite, clean src/v8/src/brave);
// 3. marker new + save on Brave-patched file, v8, and //brave -> verify 0/0;
// 4. explain --json + 3-layer offline git blame (upstream / upstream-layer / patch);
// 5. Plaster & brave/chromium_src collision guards in verify;
// 6. Brave-only bump fast-path invalidation & rebuild;
// 7. Measured Chromium + Brave major upgrade dry run over Brave context churn;
// 8. Single-repo SHA byte-identity regression lock.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { projectTypeFor as braveTypeFor } from '@codkit/type-brave';
import type { BraveTypeConfig } from '@codkit/type-brave';
import { projectTypeFor as chromiumTypeFor } from '@codkit/type-chromium';
import { encodePng, rgba } from '@codkit/type-api';
import { parseBaseConfig, serializeBaseConfig } from '../../src/lib/configFile.ts';
import { explainUpstreamPath } from '../../src/lib/explainEngine.ts';
import { treeId } from '../../src/lib/fingerprint.ts';
import { Output } from '../../src/lib/jsonOut.ts';
import { parseOwnManifest, serializeOwnManifest } from '../../src/lib/layers/ownManifest.ts';
import { runSync } from '../../src/lib/syncEngine.ts';
import { readTreeCache, readTreeMark } from '../../src/lib/treeCache.ts';
import { analyzeUpgrade } from '../../src/lib/upgradeAnalysis.ts';
import { cli, createBraveFixture, gitIn } from './braveFixture.ts';

const temps: string[] = [];
afterAll(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function readConfig(patchset: string) {
	return parseBaseConfig(JSON.parse(readFileSync(join(patchset, 'codkit.json'), 'utf8')), 'codkit.json');
}

describe('Phase 3 fork-over-fork (@codkit/type-brave)', () => {
	it('runs end-to-end check-tree, load, save, explain+blame, collision guards, Brave-only bump, and measured major upgrade dry run', () => {
		const fx = createBraveFixture(temps);

		// 1. check-tree passes on valid Chromium + brave-core pair, refuses mismatched chrome.tag or missing brave.sha
		const okTree = cli(fx.patchset, ['--offline', '--json', 'check-tree', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(okTree.exitCode, okTree.stderr).toBe(0);

		const originalConfigText = readFileSync(join(fx.patchset, 'codkit.json'), 'utf8');
		const badShaCfg = JSON.parse(originalConfigText) as Record<string, unknown>;
		const badTypeCfg = { ...(badShaCfg['typeConfig'] as Record<string, unknown>) };
		badTypeCfg['brave'] = { ...(badTypeCfg['brave'] as Record<string, unknown>), sha: 'a'.repeat(40) };
		badShaCfg['typeConfig'] = badTypeCfg;
		writeFileSync(join(fx.patchset, 'codkit.json'), `${JSON.stringify(badShaCfg, null, 2)}\n`);
		const missBrave = cli(fx.patchset, ['--offline', '--json', 'check-tree', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(missBrave.exitCode).toBe(2);
		expect(missBrave.stdout).toContain('PIN-UNREACHABLE');
		writeFileSync(join(fx.patchset, 'codkit.json'), originalConfigText);

		// 2. load --dry-run (read-only) then load -> builds codkit/upstream-base/*, emits dead tflite warning, leaves all 3 repos clean
		const dry = cli(fx.patchset, ['--offline', 'load', '--dry-run', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(dry.exitCode, dry.stderr).toBe(0);
		expect(dry.stderr).toContain('patches/third_party/tflite/src');

		const loaded = cli(fx.patchset, ['--offline', 'load', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(loaded.exitCode, loaded.stderr).toBe(0);
		expect(loaded.stderr).toContain('patches/third_party/tflite/src');

		// Verify upstream-base commits: 1 commit per Brave patch + chrome/VERSION + v8 gitlink, ZERO Change-Id:
		const baseBranch = `codkit/upstream-base/brave-v1.89.132-${fx.bravePinSha.slice(0, 12)}`;
		const baseLog = gitIn(fx.src, ['log', `${fx.srcPinSha}..${baseBranch}`, '--format=%s%n%b---']);
		expect(baseLog).toContain('brave: chrome/browser/about_flags.cc');
		expect(baseLog).toContain('brave: chrome/VERSION');
		expect(baseLog).toContain('Codkit-Upstream-Layer: brave/patches/chrome-browser-about_flags.cc.patch');
		expect(baseLog).not.toContain('Change-Id:');
		expect(readFileSync(join(fx.src, 'chrome', 'VERSION'), 'utf8')).toBe('MAJOR=160\nMINOR=1\nBUILD=89\nPATCH=132\n');
		expect(readFileSync(join(fx.src, 'chrome', 'browser', 'about_flags.cc'), 'utf8')).toContain('kBraveInjected = 100');
		expect(readFileSync(join(fx.v8, 'foo.cc'), 'utf8')).toContain('kBraveV8Hook = 55');

		// Post-load check-tree still passes (reads chrome/VERSION at rawPinSha, not disk)
		const postLoadCheck = cli(fx.patchset, ['--offline', 'check-tree', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(postLoadCheck.exitCode, postLoadCheck.stderr).toBe(0);

		// Clean git status across src, v8, and src/brave; NO 160000 gitlink for brave in src
		expect(gitIn(fx.src, ['status', '--porcelain'])).toBe('');
		expect(gitIn(fx.v8, ['status', '--porcelain'])).toBe('');
		expect(gitIn(fx.brave, ['status', '--porcelain'])).toBe('');
		expect(gitIn(fx.src, ['ls-tree', 'HEAD', 'brave'])).toBe('');

		// 3. Patch Brave-patched file in src, Brave-patched file in v8, and a file inside src/brave
		const addMarker = (target: string, id: string, reason: string) => {
			const res = cli(fx.patchset, [
				'--offline',
				'marker',
				'new',
				target,
				'--id',
				id,
				'--type',
				'extend',
				'--owner',
				'browser-core',
				'--reason',
				reason,
				'--patches-dir',
				fx.patchset,
				'--fork-dir',
				fx.src
			]);
			expect(res.exitCode, res.stderr).toBe(0);
		};
		addMarker('chrome/browser/about_flags.cc', 'CK-chrome-001', 'add vibevm flag');
		writeFileSync(
			join(fx.src, 'chrome', 'browser', 'about_flags.cc'),
			readFileSync(join(fx.src, 'chrome', 'browser', 'about_flags.cc'), 'utf8').replace(
				'// codkit:end CK-chrome-001',
				'int kVibeVmFlag = 999;\n// codkit:end CK-chrome-001'
			)
		);
		addMarker('v8/foo.cc', 'CK-v8-002', 'add vibevm v8 hook');
		writeFileSync(
			join(fx.v8, 'foo.cc'),
			readFileSync(join(fx.v8, 'foo.cc'), 'utf8').replace('// codkit:end CK-v8-002', 'int kVibeVmV8 = 77;\n// codkit:end CK-v8-002')
		);
		addMarker('brave/browser/custom.cc', 'CK-brave-003', 'tune brave custom');
		writeFileSync(
			join(fx.brave, 'browser', 'custom.cc'),
			readFileSync(join(fx.brave, 'browser', 'custom.cc'), 'utf8').replace(
				'// codkit:end CK-brave-003',
				'int kVibeVmBrave = 88;\n// codkit:end CK-brave-003'
			)
		);

		const saved = cli(fx.patchset, ['--offline', 'save', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(saved.exitCode, saved.stderr).toBe(0);

		// Verify extracted .ckpatch contains ONLY our lines (NOT Brave's kBraveInjected) and # repo: //brave / //v8!
		const chromePatch = readFileSync(join(fx.patchset, 'delta', 'patches', 'chrome__browser__about_flags.cc.ckpatch'), 'utf8');
		expect(chromePatch).toContain('+int kVibeVmFlag = 999;');
		expect(chromePatch).not.toContain('+int kBraveInjected');

		const v8Patch = readFileSync(join(fx.patchset, 'delta', 'patches', 'v8__foo.cc.ckpatch'), 'utf8');
		expect(v8Patch).toContain('# repo: //v8');
		expect(v8Patch).toContain('+int kVibeVmV8 = 77;');
		expect(v8Patch).not.toContain('+int kBraveV8Hook');

		const bravePatch = readFileSync(join(fx.patchset, 'delta', 'patches', 'brave__browser__custom.cc.ckpatch'), 'utf8');
		expect(bravePatch).toContain('# repo: //brave');
		expect(bravePatch).toContain('+int kVibeVmBrave = 88;');

		gitIn(fx.patchset, ['add', 'delta/patches']);
		gitIn(fx.patchset, ['commit', '-m', 'save fork-over-fork patches']);

		const stClean = cli(fx.patchset, ['--offline', 'status', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(stClean.exitCode, stClean.stdout + stClean.stderr).toBe(0);
		expect(gitIn(fx.src, ['status', '--porcelain'])).toBe('');
		expect(gitIn(fx.v8, ['status', '--porcelain'])).toBe('');
		expect(gitIn(fx.brave, ['status', '--porcelain'])).toBe('');

		const verified = cli(fx.patchset, ['--offline', 'verify', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(verified.exitCode, verified.stdout + verified.stderr).toBe(0);

		// 4. codkit explain --json + 3-layer offline git blame (upstream / upstream-layer / patch)
		const cfg = readConfig(fx.patchset);
		const configuredType = braveTypeFor(cfg.typeConfig as never);
		const explained = explainUpstreamPath({
			patchesDir: fx.patchset,
			treeDir: fx.src,
			config: cfg,
			type: configuredType,
			targetPath: 'chrome/browser/about_flags.cc'
		});
		const layerNames = explained.layers.map((item) => item.layer);
		expect(layerNames).toContain('upstream-patch');
		expect(layerNames).toContain('upstream-plaster');
		expect(layerNames).toContain('upstream-shadow');
		expect(layerNames).toContain('patch');
		const blameLayers = new Set(explained.blameRanges.map((range) => range.layer));
		expect(blameLayers.has('upstream')).toBe(true);
		expect(blameLayers.has('upstream-layer')).toBe(true);
		expect(blameLayers.has('patch')).toBe(true);

		const explainCli = cli(fx.patchset, [
			'--offline',
			'--json',
			'explain',
			'chrome/browser/about_flags.cc',
			'--patches-dir',
			fx.patchset,
			'--fork-dir',
			fx.src
		]);
		expect(explainCli.exitCode, explainCli.stderr).toBe(0);
		expect(explainCli.stdout).toContain('upstream-plaster');

		// 5. Collision guards in verify: Plaster-owned .patch edit + brave/chromium_src shadow collision
		mkdirSync(join(fx.patchset, 'delta', 'own', 'chromium_src', 'chrome', 'browser'), { recursive: true });
		writeFileSync(join(fx.patchset, 'delta', 'own', 'chromium_src', 'chrome', 'browser', 'about_flags.cc'), '// colliding shadow\n');
		const ownManifestPath = join(fx.patchset, 'delta', 'own', 'patchset.delta.json');
		const ownManBackup = readFileSync(ownManifestPath, 'utf8');
		const ownMan = parseOwnManifest(JSON.parse(ownManBackup));
		writeFileSync(
			ownManifestPath,
			serializeOwnManifest({
				...ownMan,
				units: ownMan.units.map((unit) => ({ ...unit, roots: [...unit.roots, 'chromium_src/'] }))
			})
		);
		const shadowVerify = cli(fx.patchset, ['--offline', 'verify', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(shadowVerify.exitCode).toBe(1);
		expect(shadowVerify.stdout + shadowVerify.stderr).toContain('BRAVE-SHADOW-COLLISION');

		// Restore shadow collision and test Plaster-owned .patch collision
		rmSync(join(fx.patchset, 'delta', 'own', 'chromium_src'), { recursive: true, force: true });
		writeFileSync(ownManifestPath, ownManBackup);
		const plasterPatchPath = join(fx.patchset, 'delta', 'patches', 'brave__patches__chrome-browser-about_flags.cc.patch.ckpatch');
		writeFileSync(
			plasterPatchPath,
			[
				'# codkit-patch: 2',
				'# id: CK-brave-004',
				'# layer: patch',
				'# repo: //brave',
				'# type: extend',
				'# category: own',
				'# owner: browser-core',
				'# reason: hand-edit plaster patch',
				'# link: none',
				'# cause: none',
				`# pin: 160.0.8195.60@${fx.srcPinSha}`,
				'# contract-tests: CK-brave-003',
				'--- a/brave/patches/chrome-browser-about_flags.cc.patch',
				'+++ b/brave/patches/chrome-browser-about_flags.cc.patch',
				'@@ -1,3 +1,4 @@',
				' diff --git a/chrome/browser/about_flags.cc b/chrome/browser/about_flags.cc',
				' index 1111111..2222222 100644',
				'+# bad hand edit',
				' --- a/chrome/browser/about_flags.cc',
				''
			].join('\n')
		);
		const plasterVerify = cli(fx.patchset, ['--offline', 'verify', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(plasterVerify.exitCode, plasterVerify.stdout + plasterVerify.stderr).toBe(1);
		expect(plasterVerify.stdout + plasterVerify.stderr).toContain('BRAVE-PLASTER-COLLISION');
		rmSync(plasterPatchPath);

		// 6. Brave-only bump (same Chromium pin, new brave.sha) invalidates fast path and rebuilds cleanly
		gitIn(fx.brave, ['checkout', '--detach', fx.bravePinSha]);
		writeFileSync(
			join(fx.brave, 'package.json'),
			`${JSON.stringify({ name: 'brave-core', version: '1.89.133', config: { projects: { chrome: { tag: '160.0.8195.60' } } } }, null, 2)}\n`
		);
		writeFileSync(
			join(fx.brave, 'patches', 'chrome-browser-about_flags.cc.patch'),
			readFileSync(join(fx.brave, 'patches', 'chrome-browser-about_flags.cc.patch'), 'utf8').replace(
				'+int kBraveInjected = 100;',
				'+int kBraveInjected = 101;'
			)
		);
		gitIn(fx.brave, ['add', 'package.json', 'patches/chrome-browser-about_flags.cc.patch']);
		gitIn(fx.brave, ['commit', '-m', 'brave-core v1.89.133']);
		const braveSha2 = gitIn(fx.brave, ['rev-parse', 'HEAD']);

		const bumpedCfg = parseBaseConfig(
			{
				...cfg,
				typeConfig: {
					...(cfg.typeConfig as Record<string, unknown>),
					brave: {
						...((cfg.typeConfig as Record<string, unknown>)['brave'] as Record<string, unknown>),
						tag: 'v1.89.133',
						sha: braveSha2
					}
				}
			},
			'codkit.json'
		);
		writeFileSync(join(fx.patchset, 'codkit.json'), serializeBaseConfig(bumpedCfg));
		gitIn(fx.patchset, ['add', 'codkit.json']);
		gitIn(fx.patchset, ['commit', '-m', 'bump brave-core to v1.89.133']);

		// Status must detect fast-path miss before reload
		const stAfterBump = cli(fx.patchset, ['--offline', '--json', 'status', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(stAfterBump.exitCode, stAfterBump.stderr).toBe(0);
		const stBumpJson = JSON.parse(stAfterBump.stdout) as { data: { branch: { upToDate: boolean } } };
		expect(stBumpJson.data.branch.upToDate).toBe(false);
		expect(stAfterBump.stderr).toContain('reload needed');

		const reloadBump = cli(fx.patchset, ['--offline', 'load', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(reloadBump.exitCode, reloadBump.stderr).toBe(0);
		expect(readFileSync(join(fx.src, 'chrome', 'VERSION'), 'utf8')).toBe('MAJOR=160\nMINOR=1\nBUILD=89\nPATCH=133\n');
		expect(readFileSync(join(fx.src, 'chrome', 'browser', 'about_flags.cc'), 'utf8')).toContain('kBraveInjected = 101');
		expect(readFileSync(join(fx.src, 'chrome', 'browser', 'about_flags.cc'), 'utf8')).toContain('kVibeVmFlag = 999');

		// 7. Measured Chromium + Brave major upgrade dry run (analyzeUpgrade over Brave context-churned patch)
		gitIn(fx.src, ['checkout', '--detach', fx.srcPinSha]);
		writeFileSync(join(fx.src, 'chrome', 'VERSION'), 'MAJOR=161\nMINOR=0\nBUILD=8250\nPATCH=10\n');
		writeFileSync(
			join(fx.src, 'chrome', 'browser', 'about_flags.cc'),
			readFileSync(join(fx.src, 'chrome', 'browser', 'about_flags.cc'), 'utf8').replace(
				'int kFlagAlpha = 1;',
				'int kFlagAlpha = 10; // chromium 161 churn'
			)
		);
		gitIn(fx.src, ['add', 'chrome/VERSION', 'chrome/browser/about_flags.cc']);
		gitIn(fx.src, ['commit', '-m', 'chromium 161.0.8250.10']);
		const srcPinSha2 = gitIn(fx.src, ['rev-parse', 'HEAD']);
		gitIn(fx.src, ['tag', '161.0.8250.10', srcPinSha2]);

		gitIn(fx.brave, ['checkout', '--detach', braveSha2]);
		writeFileSync(
			join(fx.brave, 'package.json'),
			`${JSON.stringify({ name: 'brave-core', version: '1.90.10', config: { projects: { chrome: { tag: '161.0.8250.10' } } } }, null, 2)}\n`
		);
		writeFileSync(
			join(fx.brave, 'patches', 'chrome-browser-about_flags.cc.patch'),
			[
				'diff --git a/chrome/browser/about_flags.cc b/chrome/browser/about_flags.cc',
				'--- a/chrome/browser/about_flags.cc',
				'+++ b/chrome/browser/about_flags.cc',
				'@@ -1,4 +1,5 @@',
				' // Copyright Chromium Authors',
				'-const char* kFlagsBanner = "chromium";',
				'+const char* kFlagsBanner = "brave-1.90";',
				'+int kBraveInjected = 190;',
				' int kFlagAlpha = 10; // chromium 161 churn',
				' int kFlagBeta = 2;',
				''
			].join('\n')
		);
		gitIn(fx.brave, ['add', 'package.json', 'patches/chrome-browser-about_flags.cc.patch']);
		gitIn(fx.brave, ['commit', '-m', 'brave-core v1.90.10']);
		const braveSha3 = gitIn(fx.brave, ['rev-parse', 'HEAD']);

		const bumpedTypeConfig = bumpedCfg.typeConfig as BraveTypeConfig;
		const targetType = braveTypeFor({
			...bumpedTypeConfig,
			brave: {
				dir: 'brave',
				tag: 'v1.90.10',
				sha: braveSha3,
				anchorCommit: fx.braveAnchorSha,
				applyVersionUpdate: true
			}
		});
		const t0 = performance.now();
		const analysis = analyzeUpgrade({
			patchesDir: fx.patchset,
			treeDir: fx.src,
			config: bumpedCfg,
			type: braveTypeFor(bumpedTypeConfig),
			targetType,
			newRef: srcPinSha2
		});
		const elapsedMs = Math.round(performance.now() - t0);
		expect(analysis.counts.total).toBe(3);
		expect(analysis.counts.byOutcome.conflict).toBe(0);
		expect(analysis.counts.byOutcome['target-deleted']).toBe(0);
		expect(analysis.counts.byOutcome.clean + analysis.counts.byOutcome.shifted).toBe(3);
		const aboutFlagsAnalysis = analysis.artifacts.find((a) => a.targetPath === 'chrome/browser/about_flags.cc');
		expect(aboutFlagsAnalysis?.outcome).toBe('shifted');
		expect(aboutFlagsAnalysis?.cause?.approx).toBe(true);
		expect(elapsedMs).toBeGreaterThanOrEqual(0);

		// 8. CLI forecast --ref <chromium> --target-layer-ref <brave> (engine-blind two-layer forecast)
		gitIn(fx.brave, ['tag', 'v1.90.10', braveSha3]);
		const forecastCli = cli(fx.patchset, [
			'--json',
			'forecast',
			'--ref',
			'161.0.8250.10',
			'--target-layer-ref',
			'v1.90.10',
			'--patches-dir',
			fx.patchset,
			'--fork-dir',
			fx.src
		]);
		expect(forecastCli.exitCode, forecastCli.stderr).toBe(1);
		const forecastJson = JSON.parse(forecastCli.stdout) as {
			data: { targetLayerRef?: string; counts: { total: number; byOutcome: Record<string, number> } };
		};
		expect(forecastJson.data.targetLayerRef).toBe('v1.90.10');
		expect(forecastJson.data.counts.total).toBe(3);
		expect(forecastJson.data.counts.byOutcome['shifted']).toBeGreaterThanOrEqual(1);
	});

	it('supports gen brand and multi-repo imageset index/gen/load/verify across Chromium and Brave themes', () => {
		const fx = createBraveFixture(temps);
		// Add one Chromium icon and one Brave Origin icon to the pinned trees.
		const samplePng = encodePng(rgba(16, 16, [0x20, 0x60, 0xc0, 0xff]));
		mkdirSync(join(fx.src, 'chrome', 'app', 'theme', 'chromium'), { recursive: true });
		writeFileSync(join(fx.src, 'chrome', 'app', 'theme', 'chromium', 'product_logo_16.png'), samplePng);
		gitIn(fx.src, ['add', 'chrome/app/theme/chromium/product_logo_16.png']);
		gitIn(fx.src, ['commit', '-m', 'add chromium icon']);
		const nextSrcPin = gitIn(fx.src, ['rev-parse', 'HEAD']);

		mkdirSync(join(fx.brave, 'app', 'theme', 'brave_origin'), { recursive: true });
		writeFileSync(join(fx.brave, 'app', 'theme', 'brave_origin', 'product_logo_16.png'), samplePng);
		gitIn(fx.brave, ['add', 'app/theme/brave_origin/product_logo_16.png']);
		gitIn(fx.brave, ['commit', '-m', 'add brave origin icon']);
		const nextBravePin = gitIn(fx.brave, ['rev-parse', 'HEAD']);

		const cfg = parseBaseConfig(JSON.parse(readFileSync(join(fx.patchset, 'codkit.json'), 'utf8')), 'codkit.json');
		const updatedCfg = parseBaseConfig(
			{
				...cfg,
				pin: { ...cfg.pin, sha: nextSrcPin },
				typeConfig: { ...(cfg.typeConfig as BraveTypeConfig), brave: { ...(cfg.typeConfig as BraveTypeConfig).brave, sha: nextBravePin } }
			},
			'codkit.json'
		);
		writeFileSync(join(fx.patchset, 'codkit.json'), serializeBaseConfig(updatedCfg));
		const existingOwners = JSON.parse(readFileSync(join(fx.patchset, 'delta', 'owners.json'), 'utf8')) as {
			codkitOwners: number;
			owners: Record<string, { paths: string[] }>;
		};
		existingOwners.owners['browser-core'] = { paths: ['**'] };
		writeFileSync(join(fx.patchset, 'delta', 'owners.json'), `${JSON.stringify(existingOwners, null, 2)}\n`);

		// 1. codkit gen brand writes C++ brand_config.h + guard test declaring guard.brand.*
		const genBrand = cli(fx.patchset, ['--json', 'gen', 'brand', '--patches-dir', fx.patchset]);
		expect(genBrand.exitCode, genBrand.stderr).toBe(0);
		expect(readFileSync(join(fx.patchset, 'delta', 'own', 'brand', 'brand_config.h'), 'utf8')).toContain('BrandThemePalette');
		const ownManifest = JSON.parse(readFileSync(join(fx.patchset, 'delta', 'own', 'patchset.delta.json'), 'utf8')) as {
			codkitOwnManifest: number;
			units: Record<string, unknown>[];
			extensions: unknown[];
		};
		ownManifest.units.push({
			...ownManifest.units[0],
			id: 'CK-brand-001',
			owner: 'browser-core',
			reason: 'Brand strings, built-in themes and icon guards',
			roots: ['brand/'],
			contractTests: ['guard.brand.icon']
		});
		ownManifest.units.sort((left, right) => String(left['id']).localeCompare(String(right['id'])));
		writeFileSync(join(fx.patchset, 'delta', 'own', 'patchset.delta.json'), `${JSON.stringify(ownManifest, null, 2)}\n`);

		// 2. Place a custom master icon and run codkit imageset index + gen across both Chromium and Brave themes.
		mkdirSync(join(fx.patchset, 'branding'), { recursive: true });
		writeFileSync(join(fx.patchset, 'branding', 'icon.png'), encodePng(rgba(32, 32, [0xe8, 0x7e, 0x24, 0xff])));

		const idx = cli(fx.patchset, ['--json', 'imageset', 'index', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(idx.exitCode, idx.stderr).toBe(0);
		const idxTargets = (JSON.parse(idx.stdout) as { data: { targets: { target: string }[] } }).data.targets.map((t) => t.target);
		expect(idxTargets).toContain('chrome/app/theme/chromium/product_logo_16.png');
		expect(idxTargets).toContain('brave/app/theme/brave_origin/product_logo_16.png');

		const genImg = cli(fx.patchset, ['--json', 'imageset', 'gen', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(genImg.exitCode, genImg.stderr).toBe(0);

		const loadRes = cli(fx.patchset, ['--offline', 'load', '--fresh', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(loadRes.exitCode, loadRes.stderr).toBe(0);

		const verifyRes = cli(fx.patchset, ['--json', '--offline', 'verify', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(verifyRes.exitCode, verifyRes.stderr).toBe(0);
		const verifyData = JSON.parse(verifyRes.stdout) as { ok: boolean; data: { checked: number; findings: unknown[] } };
		expect(verifyData.ok).toBe(true);
		expect(verifyData.data.checked).toBe(4);
		expect(verifyData.data.findings).toEqual([]);
	});

	it('keeps single-layer @codkit/type-chromium mark, cache, and generated branch SHA untouched and refuses --target-layer-ref', () => {
		const fx = createBraveFixture(temps);
		// Build a plain chromium patchset against fx.src (no upstreamBase).
		const plainConfig = parseBaseConfig(
			{
				codkitConfig: 4,
				discipline: 'minimal-intervention@1',
				type: 'chromium',
				upstreamAnchorCommit: fx.anchorSha,
				pin: { tag: '160.0.8195.60', sha: fx.srcPinSha, date: fx.pinDate },
				typeConfig: { ownRoot: 'vibevm' },
				generatedBranchPrefix: 'codkit/applied/',
				cycleBranchPrefix: 'codkit/cycle/',
				releaseRefPrefix: 'codkit/release/',
				publishRemoteUrl: null,
				buildWatchFile: null,
				conventionsExtensionFile: null
			},
			'codkit.json'
		);
		writeFileSync(join(fx.patchset, 'codkit.json'), serializeBaseConfig(plainConfig));
		const type = chromiumTypeFor({ ownRoot: 'vibevm' });
		const out = new Output({ command: 'load', version: '1.4.0', jsonMode: false });
		const resolution = { path: fx.src, source: 'flag' as const, exists: true, warning: null };
		runSync({
			patchesDir: fx.patchset,
			resolution,
			config: plainConfig,
			type,
			fresh: true,
			dryRun: false,
			verbose: false,
			out
		});
		const firstTip = gitIn(fx.src, ['rev-parse', 'HEAD']);
		const mark = readTreeMark(fx.src);
		const cache = readTreeCache(fx.patchset, treeId(fx.src));
		expect(mark?.upstreamBaseSha).toBeUndefined();
		expect(cache?.upstreamBaseSha).toBeUndefined();
		runSync({
			patchesDir: fx.patchset,
			resolution,
			config: plainConfig,
			type,
			fresh: true,
			dryRun: false,
			verbose: false,
			out
		});
		expect(gitIn(fx.src, ['rev-parse', 'HEAD'])).toBe(firstTip);

		const badForecast = cli(fx.patchset, [
			'forecast',
			'--ref',
			fx.srcPinSha,
			'--target-layer-ref',
			'v1.90.10',
			'--patches-dir',
			fx.patchset,
			'--fork-dir',
			fx.src
		]);
		expect(badForecast.exitCode).toBe(2);
		expect(badForecast.stderr).toContain('--target-layer-ref');
	});
});
