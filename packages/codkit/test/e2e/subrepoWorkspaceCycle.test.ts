// e2e: multi-repo workspace finish/remove (clean 160000 gitlinks, dirty child
// refusal, subrepo-index cache allowance, crash-recovery retry after
// patchset-removed) and multi-repo cycle provisional materialization.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { projectTypeFor as chromiumTypeFor } from '@codkit/type-chromium';
import { parseBaseConfig } from '../../src/lib/configFile.ts';
import { Output } from '../../src/lib/jsonOut.ts';
import { classifyUpgradeInventory } from '../../src/lib/cycleClassify.ts';
import { materializeCycleApply } from '../../src/lib/cycleMaterialize.ts';
import { scanDormantSubrepos, subrepoIndexPath } from '../../src/lib/subrepoIndex.ts';
import { createWorkspace } from '../../src/lib/workspaceCreate.ts';
import { finishWorkspace } from '../../src/lib/workspaceFinish.ts';
import { removeWorkspace } from '../../src/lib/workspaceRemove.ts';
import { cli, createMultiRepoFixture, gitIn } from './subrepoFixture.ts';

const temps: string[] = [];
afterAll(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe('Phase 2 multi-repo workspace finish/remove and cycle materialization', () => {
	it('verifies clean 160000 gitlinks, refuses dirty child on workspace remove, allows subrepo-index cache, and survives crash recovery', () => {
		const fx = createMultiRepoFixture(temps);
		const registryRoot = mkdtempSync(join(tmpdir(), 'codkit-subrepo-ws-reg-'));
		const wsParent = mkdtempSync(join(tmpdir(), 'codkit-subrepo-ws-dir-'));
		temps.push(registryRoot, wsParent);

		const created = createWorkspace({
			registryRoot,
			directory: wsParent,
			name: 'chromium-multi',
			patchesRepository: fx.patchset,
			forkRepository: fx.src,
			owner: { id: 'test-owner', session: 'session-1' }
		});
		expect(created.state).toBe('active');

		// Populate real nested child repos inside the workspace fork worktree
		// (v8 as a patched child + third_party/dormant2 as a dormant child) at their
		// exact 160000 index commits, simulating gclient hydration.
		const wsV8 = join(created.fork.path, 'v8');
		mkdirSync(wsV8, { recursive: true });
		gitIn(wsV8, ['clone', fx.v8, '.']);
		gitIn(wsV8, ['checkout', '--detach', fx.v8PinSha]);

		const dormant2Sha = gitIn(fx.dormant2, ['rev-parse', 'HEAD']);
		const wsDormant2 = join(created.fork.path, 'third_party', 'dormant2');
		mkdirSync(wsDormant2, { recursive: true });
		gitIn(wsDormant2, ['clone', fx.dormant2, '.']);
		gitIn(wsDormant2, ['checkout', '--detach', dormant2Sha]);

		// Write .codkit/cache/subrepo-index.json in workspace patchset (must be tolerated by finish & remove).
		const cfg = parseBaseConfig(JSON.parse(readFileSync(join(created.patchset.path, 'codkit.json'), 'utf8')), 'codkit.json');
		const chromType = chromiumTypeFor(cfg.typeConfig);
		scanDormantSubrepos({
			patchesDir: created.patchset.path,
			treeDir: created.fork.path,
			patchedRepos: chromType.layout.patchedRepos,
			deep: true
		});
		expect(existsSync(subrepoIndexPath(created.patchset.path))).toBe(true);

		const finished = finishWorkspace({ registryRoot, name: 'chromium-multi', type: chromType });
		expect(finished.state).toBe('finished');

		// Dirtying the nested child repo must cause removeWorkspace(allowGitlinks: true) to refuse loudly.
		writeFileSync(join(wsV8, 'foo.cc'), '// dirty child edit\n');
		expect(() => removeWorkspace({ registryRoot, name: 'chromium-multi', allowGitlinks: true })).toThrow(
			/uncommitted changes|dirty|submodule/i
		);
		gitIn(wsV8, ['checkout', '--', 'foo.cc']);

		// Non-multi-repo callers (allowGitlinks omitted) still refuse 160000 gitlinks.
		expect(() => removeWorkspace({ registryRoot, name: 'chromium-multi' })).toThrow(/submodule/i);

		// Simulate crash right after patchset checkout is removed; retry must reconcile cleanly!
		expect(() =>
			removeWorkspace({
				registryRoot,
				name: 'chromium-multi',
				allowGitlinks: true,
				checkpoint: (stage) => {
					if (stage === 'patchset-removed') throw new Error('simulated crash after patchset-removed');
				}
			})
		).toThrow('simulated crash after patchset-removed');
		expect(existsSync(created.patchset.path)).toBe(false);
		expect(existsSync(created.fork.path)).toBe(true);

		const recovered = removeWorkspace({ registryRoot, name: 'chromium-multi', allowGitlinks: true });
		expect(recovered.state).toBe('removed');
		expect(existsSync(created.fork.path)).toBe(false);
	});

	it('materializes multi-repo cycle apply onto a bumped target pin across src and v8', () => {
		const fx = createMultiRepoFixture(temps);
		expect(cli(fx.patchset, ['--offline', 'load', '--patches-dir', fx.patchset, '--fork-dir', fx.src]).exitCode).toBe(0);

		// Add a patch in v8/foo.cc and save it.
		expect(
			cli(fx.patchset, [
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
				'v8 cycle hook',
				'--patches-dir',
				fx.patchset,
				'--fork-dir',
				fx.src
			]).exitCode
		).toBe(0);
		const v8Text = readFileSync(join(fx.v8, 'foo.cc'), 'utf8').replace(
			'// codkit:end CK-v8-001',
			'int kV8Cycle = 7;\n// codkit:end CK-v8-001'
		);
		writeFileSync(join(fx.v8, 'foo.cc'), v8Text, 'utf8');
		expect(cli(fx.patchset, ['--offline', 'save', '--patches-dir', fx.patchset, '--fork-dir', fx.src]).exitCode).toBe(0);
		gitIn(fx.patchset, ['add', '-A']);
		gitIn(fx.patchset, ['commit', '-m', 'add v8 patch']);

		// Create bumped upstream target pin where v8 moved cleanly (non-overlapping line).
		gitIn(fx.v8, ['checkout', '--detach', fx.v8PinSha]);
		writeFileSync(join(fx.v8, 'foo.cc'), '// header\nint kV8Base = 1;\nint kV8UpstreamNew = 42;\nint kV8Tail = 2;\n');
		gitIn(fx.v8, ['add', 'foo.cc']);
		gitIn(fx.v8, ['commit', '-m', 'v8 upstream bump']);
		const v8TargetSha = gitIn(fx.v8, ['rev-parse', 'HEAD']);
		gitIn(fx.v8, ['checkout', 'codkit/applied/160.0.8195.60']);

		gitIn(fx.src, ['checkout', '--detach', fx.srcPinSha]);
		gitIn(fx.src, ['update-index', '--cacheinfo', `160000,${v8TargetSha},v8`]);
		gitIn(fx.src, ['commit', '-m', 'src bump 160.0.8195.61']);
		const srcTargetSha = gitIn(fx.src, ['rev-parse', 'HEAD']);
		const targetDate = gitIn(fx.src, ['show', '-s', '--format=%cs', srcTargetSha]);
		gitIn(fx.src, ['tag', '160.0.8195.61', srcTargetSha]);
		gitIn(fx.src, ['checkout', 'codkit/applied/160.0.8195.60']);

		const sourceCfg = parseBaseConfig(JSON.parse(readFileSync(join(fx.patchset, 'codkit.json'), 'utf8')), 'codkit.json');
		const chromType = chromiumTypeFor(sourceCfg.typeConfig);
		const classified = classifyUpgradeInventory({
			patchesDir: fx.patchset,
			treeDir: fx.src,
			type: chromType,
			expectedPin: `${sourceCfg.pin.tag}@${sourceCfg.pin.sha}`,
			oldPin: sourceCfg.pin.sha,
			newRef: srcTargetSha
		});
		expect(classified.classifications).toHaveLength(1);
		expect(classified.classifications[0]?.outcome).not.toBe('conflict');

		const targetCfg = {
			...sourceCfg,
			pin: { tag: '160.0.8195.61', sha: srcTargetSha, date: targetDate }
		};
		const out = new Output({
			command: 'cycle',
			version: '0.0.0',
			jsonMode: true,
			streams: { writeOut: () => {}, writeErr: () => {} }
		});
		const mat = materializeCycleApply({
			patchesDir: fx.patchset,
			resolution: { path: fx.src, source: 'flag', warning: null, exists: true },
			config: targetCfg,
			type: chromType,
			sourcePin: sourceCfg.pin,
			classifications: classified.classifications.filter((entry) => entry.kind !== 'resource'),
			out
		});
		expect(mat.blockers).toEqual([]);
		const finalV8 = readFileSync(join(fx.v8, 'foo.cc'), 'utf8');
		expect(finalV8).toContain('kV8UpstreamNew = 42');
		expect(finalV8).toContain('kV8Cycle = 7');
	});
});
