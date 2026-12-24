// e2e: multi-repository DEPS sub-repo patching (`patchedRepos`), progressive
// dormant indexing (`status --deep`), O(1) promotion, `verify`, `explain`,
// `ci --effective-diff`, `forecast` (including shallow-child cause: null),
// `saved-by-gclient-*` refusal, `workspaceRemove` gitlinks, and single-repo
// generated-branch SHA byte-identity lock.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { projectTypeFor as chromiumTypeFor } from '@codkit/type-chromium';
import { parseBaseConfig, serializeBaseConfig } from '../../src/lib/configFile.ts';
import { serializeOwnManifest, parseOwnManifest } from '../../src/lib/layers/ownManifest.ts';
import { explainUpstreamPath } from '../../src/lib/explainEngine.ts';
import { Output } from '../../src/lib/jsonOut.ts';
import { formatSubrepoIndexLine, scanDormantSubrepos, subrepoIndexPath } from '../../src/lib/subrepoIndex.ts';
import { runSync } from '../../src/lib/syncEngine.ts';
import { analyzeUpgrade } from '../../src/lib/upgradeAnalysis.ts';
import { runStagedFast, runVerify } from '../../src/lib/verifyEngine.ts';
import { cli, createMultiRepoFixture, gitIn } from './subrepoFixture.ts';

const temps: string[] = [];
afterAll(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe('Phase 2 multi-repo DEPS patching and progressive indexing', () => {
	it('runs end-to-end load, marker new, save, O(1) promotion, status --deep, verify, explain, ci --effective-diff, forecast (incl. shallow), and saved-by-gclient refusal', async () => {
		const fx = createMultiRepoFixture(temps);
		const baseCommit = gitIn(fx.patchset, ['rev-parse', 'HEAD']);

		// 1. Initial load & load --dry-run -> src, v8, outer, inner all 100% clean.
		const dry = cli(fx.patchset, ['--offline', 'load', '--dry-run', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(dry.exitCode, dry.stderr).toBe(0);
		const loaded = cli(fx.patchset, ['--offline', 'load', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(loaded.exitCode, loaded.stderr).toBe(0);
		expect(gitIn(fx.src, ['status', '--porcelain'])).toBe('');
		expect(gitIn(fx.v8, ['status', '--porcelain'])).toBe('');
		expect(gitIn(fx.outer, ['status', '--porcelain'])).toBe('');
		expect(gitIn(fx.inner, ['status', '--porcelain'])).toBe('');

		// 2. Edit inside v8/ and 2-level nested third_party/outer/inner/ -> status sees both even with diff.ignoreSubmodules=dirty!
		const m1 = cli(fx.patchset, [
			'--offline',
			'marker',
			'new',
			'v8/foo.cc',
			'--id',
			'CK-v8-001',
			'--type',
			'extend',
			'--owner',
			'browser-core',
			'--reason',
			'hook v8 foo',
			'--patches-dir',
			fx.patchset,
			'--fork-dir',
			fx.src
		]);
		expect(m1.exitCode, m1.stderr).toBe(0);
		writeFileSync(
			join(fx.v8, 'foo.cc'),
			readFileSync(join(fx.v8, 'foo.cc'), 'utf8').replace('// codkit:end CK-v8-001', 'int kV8Patched = 42;\n// codkit:end CK-v8-001')
		);

		const m2 = cli(fx.patchset, [
			'--offline',
			'marker',
			'new',
			'third_party/outer/inner/leaf.cc',
			'--id',
			'CK-embed-002',
			'--type',
			'extend',
			'--owner',
			'browser-core',
			'--reason',
			'hook nested inner leaf',
			'--patches-dir',
			fx.patchset,
			'--fork-dir',
			fx.src
		]);
		expect(m2.exitCode, m2.stderr).toBe(0);
		writeFileSync(
			join(fx.inner, 'leaf.cc'),
			readFileSync(join(fx.inner, 'leaf.cc'), 'utf8').replace(
				'// codkit:end CK-embed-002',
				'int kInnerPatched = 7;\n// codkit:end CK-embed-002'
			)
		);

		const stDirty = cli(fx.patchset, ['--offline', 'status', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(stDirty.exitCode).toBe(1);
		expect(stDirty.stdout).toContain('v8/foo.cc');
		expect(stDirty.stdout).toContain('third_party/outer/inner/leaf.cc');
		expect(stDirty.stdout).not.toMatch(/^\s+M v8$/m);

		// 3. Scoped save of v8/foo.cc first, then full save -> no false CK-E-PATCHSET-MOVED!
		const savedV8 = cli(fx.patchset, [
			'--offline',
			'save',
			'v8/foo.cc',
			'--commit',
			'--message',
			'save v8 patch',
			'--patches-dir',
			fx.patchset,
			'--fork-dir',
			fx.src
		]);
		expect(savedV8.exitCode, savedV8.stderr).toBe(0);
		const v8PatchText = readFileSync(join(fx.patchset, 'delta', 'patches', 'v8__foo.cc.ckpatch'), 'utf8');
		expect(v8PatchText).toContain('# repo: //v8\n');

		const savedRest = cli(fx.patchset, [
			'--offline',
			'save',
			'--commit',
			'--message',
			'save nested inner patch',
			'--patches-dir',
			fx.patchset,
			'--fork-dir',
			fx.src
		]);
		expect(savedRest.exitCode, savedRest.stderr).toBe(0);
		const innerPatchText = readFileSync(join(fx.patchset, 'delta', 'patches', 'third_party__outer__inner__leaf.cc.ckpatch'), 'utf8');
		expect(innerPatchText).toContain('# repo: //third_party/outer/inner\n');

		// All four repos (src, v8, outer, inner) are 100% clean after save/rebuild!
		expect(gitIn(fx.src, ['status', '--porcelain'])).toBe('');
		expect(gitIn(fx.v8, ['status', '--porcelain'])).toBe('');
		expect(gitIn(fx.outer, ['status', '--porcelain'])).toBe('');
		expect(gitIn(fx.inner, ['status', '--porcelain'])).toBe('');

		// No Change-Id: on any generated commit across src, v8, outer, inner (LASTCHANGE invariant).
		for (const repoDir of [fx.src, fx.v8, fx.outer, fx.inner]) {
			const msg = gitIn(repoDir, ['log', '-1', '--format=%B']);
			expect(msg).not.toContain('Change-Id:');
		}

		// 4. Verify (including checkCompleteness across src + v8 + inner) & runStagedFast -> 0 violations.
		const verified = cli(fx.patchset, ['--offline', 'verify', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(verified.exitCode, verified.stdout + verified.stderr).toBe(0);
		expect(verified.stdout).toContain('no violations');

		// 5. Explain v8/foo.cc -> repo //v8 + offline git blame inside v8/!
		const explained = cli(fx.patchset, ['--offline', '--json', 'explain', 'v8/foo.cc', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(explained.exitCode, explained.stderr).toBe(0);
		const explainJson = JSON.parse(explained.stdout);
		expect(explainJson.data.repo).toBe('//v8');
		expect(explainJson.data.repoPinSha).toBe(fx.v8PinSha);
		expect(explainJson.data.blameAvailable).toBe(true);
		expect(explainJson.data.blameRanges.some((r: { layer: string }) => r.layer === 'upstream')).toBe(true);
		expect(explainJson.data.blameRanges.some((r: { layer: string }) => r.layer === 'codkit-generated')).toBe(true);

		// 6. O(1) promotion of dormant child third_party/dormant1 via explicit codkit save <path> --commit!
		const m3 = cli(fx.patchset, [
			'--offline',
			'marker',
			'new',
			'third_party/dormant1/bar.cc',
			'--id',
			'CK-embed-003',
			'--type',
			'extend',
			'--owner',
			'browser-core',
			'--reason',
			'promote dormant1',
			'--patches-dir',
			fx.patchset,
			'--fork-dir',
			fx.src
		]);
		expect(m3.exitCode, m3.stderr).toBe(0);
		writeFileSync(
			join(fx.dormant1, 'bar.cc'),
			readFileSync(join(fx.dormant1, 'bar.cc'), 'utf8').replace(
				'// codkit:end CK-embed-003',
				'int kPromoted = 99;\n// codkit:end CK-embed-003'
			)
		);
		const promotedSave = cli(fx.patchset, [
			'--offline',
			'save',
			'third_party/dormant1/bar.cc',
			'--commit',
			'--message',
			'promote dormant1',
			'--patches-dir',
			fx.patchset,
			'--fork-dir',
			fx.src
		]);
		expect(promotedSave.exitCode, promotedSave.stderr).toBe(0);
		const updatedCfg = JSON.parse(readFileSync(join(fx.patchset, 'codkit.json'), 'utf8'));
		expect(updatedCfg.typeConfig.patchedRepos).toContain('//third_party/dormant1');
		expect(gitIn(fx.patchset, ['status', '--porcelain'])).toBe('');
		expect(gitIn(fx.src, ['status', '--porcelain'])).toBe('');
		expect(
			gitIn(fx.dormant1, ['status', '--porcelain']),
			`save stdout:\n${promotedSave.stdout}\nsave stderr:\n${promotedSave.stderr}`
		).toBe('');

		// Verify stays green after promotion!
		const verified2 = cli(fx.patchset, ['--offline', 'verify', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(verified2.exitCode, verified2.stdout + verified2.stderr).toBe(0);

		// 7. CI --effective-diff against baseCommit produces unified cross-repo patch (a/v8/foo.cc, a/third_party/dormant1/bar.cc, no Subproject commit).
		const ciResult = cli(fx.patchset, [
			'--offline',
			'ci',
			'--profile',
			'verify',
			'--effective-diff',
			baseCommit,
			'--patches-dir',
			fx.patchset,
			'--fork-dir',
			fx.src
		]);
		expect(ciResult.exitCode, ciResult.stdout + ciResult.stderr).toBe(0);
		const effDiff = readFileSync(join(fx.patchset, '.codkit', 'out', 'effective-diff.patch'), 'utf8');
		expect(effDiff).toContain('a/v8/foo.cc');
		expect(effDiff).toContain('a/third_party/dormant1/bar.cc');
		expect(effDiff).not.toContain('Subproject commit');

		// 8. Progressive sub-repo indexer on remaining dormant child (third_party/dormant2):
		//    - cold start + zero budget gives honest partial coverage; deleting cache rebuilds;
		//    - dirty edit in dormant2 caught by `status --deep` (exit 1) and blocks `ci`.
		rmSync(subrepoIndexPath(fx.patchset), { force: true });
		let tick = 1000;
		const partial = scanDormantSubrepos({
			patchesDir: fx.patchset,
			treeDir: fx.src,
			patchedRepos: updatedCfg.typeConfig.patchedRepos,
			deep: false,
			budgetMs: 1,
			nowMs: () => {
				tick += 5;
				return tick;
			}
		});
		expect(partial.active).toBe(true);
		expect(partial.total).toBe(2);
		expect(partial.scannedThisRun).toBe(1);
		expect(partial.fullSweep).toBe(false);
		expect(existsSync(subrepoIndexPath(fx.patchset))).toBe(true);
		expect(formatSubrepoIndexLine(partial)).toContain('dormant repos scanned 1/2');
		expect(formatSubrepoIndexLine(partial)).toContain('run codkit status --deep');

		// Dirty dormant2 -> `status --deep` reports it and exits 1; `ci` refuses!
		writeFileSync(join(fx.dormant2, 'baz.cc'), '// dormant2\nint kDormant2 = 999;\n');
		const stDeep = cli(fx.patchset, ['--offline', 'status', '--deep', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(stDeep.exitCode).toBe(1);
		expect(stDeep.stdout).toContain('third_party/dormant2/baz.cc');
		expect(stDeep.stdout).toContain('dormant repos scanned 2/2 (full sweep; 1 dirty)');

		const ciBlocked = cli(fx.patchset, ['--offline', 'ci', '--profile', 'verify', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(ciBlocked.exitCode).toBe(1);
		// Restore dormant2 clean.
		gitIn(fx.dormant2, ['checkout', '--', 'baz.cc']);

		// 9. Forecast across a sub-repo pin bump (v8 moves; dormant1 & inner stay unchanged -> fast clean!).
		gitIn(fx.v8, ['checkout', '--detach', fx.v8PinSha]);
		writeFileSync(join(fx.v8, 'foo.cc'), '// header\nint kV8Base = 1;\nint kV8UpstreamExtra = 10;\nint kV8Tail = 2;\n');
		gitIn(fx.v8, ['add', 'foo.cc']);
		gitIn(fx.v8, ['commit', '-m', 'upstream v8 bump']);
		const v8NewSha = gitIn(fx.v8, ['rev-parse', 'HEAD']);
		// Also create an unrelated root commit in v8 to simulate shallow-child without ancestry for shallow test!
		gitIn(fx.v8, ['checkout', '--orphan', 'shallow-sim']);
		writeFileSync(join(fx.v8, 'foo.cc'), '// header\nint kV8Base = 1;\nint kV8ShallowConflict = 99;\nint kV8Tail = 2;\n');
		gitIn(fx.v8, ['add', 'foo.cc']);
		gitIn(fx.v8, ['commit', '-m', 'shallow tip']);
		const v8ShallowSha = gitIn(fx.v8, ['rev-parse', 'HEAD']);
		// Restore v8 back to its applied branch for clean state.
		gitIn(fx.v8, ['checkout', 'codkit/applied/160.0.8195.60']);

		// Create target src commit pointing v8 -> v8NewSha (ancestor of v8NewSha is v8PinSha)
		gitIn(fx.src, ['checkout', '--detach', fx.srcPinSha]);
		gitIn(fx.src, ['update-index', '--cacheinfo', `160000,${v8NewSha},v8`]);
		gitIn(fx.src, ['commit', '-m', 'upstream bump 160.0.8195.61']);
		const srcNewSha = gitIn(fx.src, ['rev-parse', 'HEAD']);

		// Also create target src commit pointing v8 -> v8ShallowSha (no ancestor history in v8 -> shallow cause: null!)
		gitIn(fx.src, ['checkout', '--detach', fx.srcPinSha]);
		gitIn(fx.src, ['update-index', '--cacheinfo', `160000,${v8ShallowSha},v8`]);
		gitIn(fx.src, ['commit', '-m', 'upstream shallow bump']);
		const srcShallowSha = gitIn(fx.src, ['rev-parse', 'HEAD']);
		gitIn(fx.src, ['checkout', 'codkit/applied/160.0.8195.60']);

		const cfgObj = parseBaseConfig(JSON.parse(readFileSync(join(fx.patchset, 'codkit.json'), 'utf8')), 'codkit.json');
		const chromType = chromiumTypeFor(cfgObj.typeConfig);
		const forecastNormal = analyzeUpgrade({
			patchesDir: fx.patchset,
			treeDir: fx.src,
			config: cfgObj,
			type: chromType,
			newRef: srcNewSha
		});
		expect(forecastNormal.counts.total).toBe(3);
		// inner and dormant1 did not move -> clean; v8 moved -> merged/shifted with exact v8 cause!
		const v8Analysis = forecastNormal.artifacts.find((a) => a.targetPath === 'v8/foo.cc');
		expect(v8Analysis).toBeDefined();
		expect(v8Analysis?.outcome).not.toBe('conflict');
		if (v8Analysis?.outcome !== 'clean') {
			expect(v8Analysis?.cause?.sha).toBe(v8NewSha);
		}

		// Shallow sub-repo bump must NOT throw CK-E-INTERNAL when cause degrades to null!
		const forecastShallow = analyzeUpgrade({
			patchesDir: fx.patchset,
			treeDir: fx.src,
			config: cfgObj,
			type: chromType,
			newRef: srcShallowSha
		});
		const v8Shallow = forecastShallow.artifacts.find((a) => a.targetPath === 'v8/foo.cc');
		expect(v8Shallow).toBeDefined();
		expect(v8Shallow?.cause).toBeNull();

		// 10. Simulated saved-by-gclient-* branch in child triggers loud refusal on load!
		gitIn(fx.v8, ['branch', 'saved-by-gclient-deadbeef']);
		const refusedLoad = cli(fx.patchset, ['--offline', 'load', '--fresh', '--patches-dir', fx.patchset, '--fork-dir', fx.src]);
		expect(refusedLoad.exitCode).not.toBe(0);
		expect(refusedLoad.stderr + refusedLoad.stdout).toContain('saved-by-gclient-deadbeef');
		gitIn(fx.v8, ['branch', '-D', 'saved-by-gclient-deadbeef']);

		// Verify runStagedFast works on child-repo patch when staged.
		gitIn(fx.patchset, ['reset', '--soft', 'HEAD~1']);
		const stagedRes = runStagedFast({
			patchesDir: fx.patchset,
			resolution: { path: fx.src, source: 'flag', warning: null, exists: true },
			config: cfgObj,
			type: chromType
		});
		expect(stagedRes.findings).toEqual([]);
	});

	it('keeps single-repo generated branch SHAs byte-identical when patchedRepos is omitted', () => {
		const root = mkdtempSync(join(tmpdir(), 'codkit-single-sha-'));
		temps.push(root);
		const tree = join(root, 'tree');
		const patchset = join(root, 'patchset');
		mkdirSync(join(tree, 'chrome'), { recursive: true });
		mkdirSync(join(patchset, 'delta', 'own', 'core'), { recursive: true });

		gitIn(tree, ['init', '-b', 'main']);
		writeFileSync(join(tree, 'chrome', 'VERSION'), 'MAJOR=160\nMINOR=0\nBUILD=8195\nPATCH=60\n');
		writeFileSync(join(tree, 'DEPS'), 'vars = {}\n');
		writeFileSync(join(tree, '.gn'), '\n');
		writeFileSync(join(tree, 'BUILD.gn'), '\n');
		writeFileSync(join(tree, 'chrome', 'a.cc'), 'int a = 1;\n');
		gitIn(tree, ['add', '-A']);
		gitIn(tree, ['commit', '-m', 'anchor']);
		const pinSha = gitIn(tree, ['rev-parse', 'HEAD']);
		const pinDate = gitIn(tree, ['show', '-s', '--format=%cs', pinSha]);
		gitIn(tree, ['tag', '160.0.8195.60', pinSha]);

		const cfg = parseBaseConfig(
			{
				codkitConfig: 4,
				discipline: 'minimal-intervention@1',
				pin: { tag: '160.0.8195.60', sha: pinSha, date: pinDate },
				upstreamAnchorCommit: pinSha,
				type: 'chromium',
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
		writeFileSync(join(patchset, 'codkit.json'), serializeBaseConfig(cfg), 'utf8');
		writeFileSync(
			join(patchset, 'delta', 'own', 'patchset.delta.json'),
			serializeOwnManifest(
				parseOwnManifest({
					codkitOwnManifest: 2,
					units: [],
					serviceOverrides: []
				})
			),
			'utf8'
		);
		writeFileSync(join(patchset, 'delta', 'owners.json'), JSON.stringify({ codkitOwners: 1, owners: {} }) + '\n');
		gitIn(patchset, ['init', '-b', 'main']);
		gitIn(patchset, ['add', '-A']);
		gitIn(patchset, ['commit', '-m', 'init']);

		const type = chromiumTypeFor(cfg.typeConfig);
		const out = new Output({
			command: 'load',
			version: '0.0.0',
			jsonMode: true,
			streams: { writeOut: () => {}, writeErr: () => {} }
		});
		const res = runSync({
			patchesDir: patchset,
			resolution: { path: tree, source: 'flag', warning: null, exists: true },
			config: cfg,
			type,
			out,
			fresh: false,
			dryRun: false,
			verbose: false
		});
		expect(res.exitCode).toBe(0);
		expect(res.branchTip).toBe(pinSha);
		expect(res.subrepoTips).toBeUndefined();

		// Sanity-check helpers imported directly so they stay exercised.
		const explained = explainUpstreamPath({
			patchesDir: patchset,
			treeDir: tree,
			config: cfg,
			type,
			targetPath: 'chrome/a.cc'
		});
		expect(explained.repo).toBe('//');
		const verified = runVerify({
			patchesDir: patchset,
			resolution: { path: tree, source: 'flag', warning: null, exists: true },
			config: cfg,
			type
		});
		expect(verified.findings).toEqual([]);
	});
});
