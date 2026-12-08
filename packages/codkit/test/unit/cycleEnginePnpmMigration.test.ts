import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ProjectType } from '@codkit/type-api';
import { loadConfig } from '../../src/lib/configFile.ts';
import { startCycle } from '../../src/lib/cycleControl.ts';
import { continueCycle } from '../../src/lib/cycleEngine.ts';
import { appendCycleJournalEntry } from '../../src/lib/cycleJournal.ts';
import { readCycleApplyRecord } from '../../src/lib/cycleEngineRecord.ts';
import { Output } from '../../src/lib/jsonOut.ts';
import { OVERLAY_SCHEMA_VERSION, checkOverlay, serializeOverlay } from '../../src/lib/layers/overlay.ts';
import { runVerify } from '../../src/lib/verifyEngine.ts';
import { makeUpstream, fixtureCommit, fixtureGit } from '../fixtures/makeUpstream.ts';
import { makePatchSet } from '../fixtures/makePatchSet.ts';
import { projectType as stubType } from '../fixtures/stubType.ts';
import { cleanupTempRoots, makeTempRoot } from '../support/tmp.ts';

const PNPM_WORKSPACE_V2 = `packages:
  - extensions/git
  - extensions/copilot
`;

const PNPM_LOCK_V2 = `lockfileVersion: '9.0'
packageManagerDependencies:
  pnpm:
    specifier: 12.16.0
    version: 12.16.0
packages:
  pnpm@12.16.0:
    resolution: {integrity: sha512-pnpm}
snapshots:
  pnpm@12.16.0: {}
---
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      obsolete:
        specifier: 2.0.0
        version: 2.0.0
      jschardet:
        specifier: 3.1.4
        version: 3.1.4
  extensions/copilot:
    dependencies:
      copilot-only:
        specifier: 1.0.0
        version: 1.0.0
packages:
  copilot-only@1.0.0:
    resolution: {integrity: sha512-copilot}
  jschardet@3.1.4:
    resolution: {integrity: sha512-old-jschardet}
  obsolete@2.0.0:
    resolution: {integrity: sha512-obsolete}
snapshots:
  copilot-only@1.0.0: {}
  jschardet@3.1.4: {}
  obsolete@2.0.0: {}
`;

function typeWithPnpmTargets(): ProjectType {
	return {
		...stubType,
		layers: {
			...stubType.layers,
			overlayTargets: [
				...stubType.layers.overlayTargets,
				{
					path: 'package-lock.json',
					devChannel: null,
					stampedKeys: [],
					allowedKeys: [],
					allowedRemovals: ['dependencies', 'devDependencies', 'optionalDependencies'],
					allowedDependencyUpdates: ['dependencies', 'devDependencies', 'optionalDependencies'],
					npmLockfile: true
				},
				{
					path: 'pnpm-lock.yaml',
					devChannel: null,
					stampedKeys: [],
					allowedKeys: [],
					allowedRemovals: ['dependencies', 'devDependencies', 'optionalDependencies'],
					allowedDependencyUpdates: ['dependencies', 'devDependencies', 'optionalDependencies'],
					pnpmLockfile: true
				},
				{
					path: 'pnpm-workspace.yaml',
					devChannel: null,
					stampedKeys: [],
					allowedKeys: [],
					pnpmWorkspace: true
				}
			].map((target) =>
				target.path === 'package.json'
					? {
							...target,
							allowedRemovals: ['dependencies', 'devDependencies', 'optionalDependencies'],
							allowedDependencyUpdates: ['dependencies', 'devDependencies', 'optionalDependencies']
						}
					: target
			)
		}
	};
}

describe('cycle resolve npm-to-pnpm lockfile migration', () => {
	afterAll(cleanupTempRoots);

	it('commits manifest conflict, deleted package-lock overlay and new pnpm-lock overlay atomically', async () => {
		const upstream = makeUpstream(makeTempRoot('cycle-pnpm-upstream'));
		// Add npm lockfile + dependency on t1
		fixtureGit(upstream.dir, ['checkout', '-B', 'main', 't1']);
		writeFileSync(
			join(upstream.dir, 'package.json'),
			`${JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: { obsolete: '1.0.0', jschardet: '3.1.4' } }, null, 2)}\n`,
			'utf8'
		);
		writeFileSync(
			join(upstream.dir, 'package-lock.json'),
			`${JSON.stringify(
				{
					name: 'fixture',
					lockfileVersion: 3,
					packages: {
						'': { dependencies: { obsolete: '1.0.0', jschardet: '3.1.4' } },
						'node_modules/obsolete': { version: '1.0.0' },
						'node_modules/jschardet': {
							version: '3.1.4',
							resolved: 'https://registry.example/jschardet-3.1.4.tgz',
							integrity: 'sha512-old-jschardet',
							license: 'LGPL-2.1+'
						}
					}
				},
				null,
				2
			)}\n`,
			'utf8'
		);
		fixtureCommit(upstream.dir, 'fixture: npm pin t1-npm', '2026-02-01T00:00:00Z');
		fixtureGit(upstream.dir, ['tag', 't1-npm']);
		const sourceSha = fixtureGit(upstream.dir, ['rev-parse', 'HEAD']).stdout.trim();

		// Transition upstream to pnpm on t2-pnpm: delete package-lock.json, bump obsolete, add pnpm-lock.yaml
		rmSync(join(upstream.dir, 'package-lock.json'));
		writeFileSync(
			join(upstream.dir, 'package.json'),
			`${JSON.stringify({ name: 'fixture', version: '2.0.0', packageManager: 'pnpm@12.16.0', dependencies: { obsolete: '2.0.0', jschardet: '3.1.4' } }, null, 2)}\n`,
			'utf8'
		);
		writeFileSync(join(upstream.dir, 'pnpm-workspace.yaml'), PNPM_WORKSPACE_V2, 'utf8');
		writeFileSync(join(upstream.dir, 'pnpm-lock.yaml'), PNPM_LOCK_V2, 'utf8');
		fixtureCommit(upstream.dir, 'fixture: migrate upstream to pnpm', '2026-02-02T00:00:00Z');
		fixtureGit(upstream.dir, ['tag', 't2-pnpm']);
		const targetSha = fixtureGit(upstream.dir, ['rev-parse', 'HEAD']).stdout.trim();

		const patchesDir = makeTempRoot('cycle-pnpm-patchset');
		makePatchSet(patchesDir, { ...upstream, t1: { tag: 't1-npm', sha: sourceSha, dateIso: '2026-02-01T00:00:00Z' } });
		writeFileSync(join(patchesDir, '.git', 'info', 'exclude'), '.codkit/\n', 'utf8');
		mkdirSync(join(patchesDir, 'delta', 'overlays'), { recursive: true });
		writeFileSync(
			join(patchesDir, 'delta', 'overlays', 'package.json.overlay.json'),
			serializeOverlay({
				codkitOverlay: OVERLAY_SCHEMA_VERSION,
				id: 'CK-build-011',
				target: 'package.json',
				type: 'modify',
				category: 'own',
				owner: 'product',
				reason: 'remove obsolete dependency',
				link: 'none',
				cause: 'none',
				pin: `t1-npm@${sourceSha}`,
				contractTests: ['build.guard.deps'],
				operations: [{ op: 'remove', path: ['dependencies', 'obsolete'], expectUpstream: '1.0.0' }]
			}),
			'utf8'
		);
		writeFileSync(
			join(patchesDir, 'delta', 'overlays', 'package-lock.json.overlay.json'),
			serializeOverlay({
				codkitOverlay: OVERLAY_SCHEMA_VERSION,
				id: 'CK-build-012',
				target: 'package-lock.json',
				type: 'modify',
				category: 'own',
				owner: 'product',
				reason: 'prune obsolete dependency from npm lockfile',
				link: 'none',
				cause: 'none',
				pin: `t1-npm@${sourceSha}`,
				contractTests: ['build.guard.deps'],
				operations: [{ op: 'npm-prune', path: ['packages', '', 'dependencies', 'obsolete'], expectUpstream: '1.0.0' }]
			}),
			'utf8'
		);
		fixtureCommit(patchesDir, 'fixture: add npm dependency overlays', '2026-02-01T01:00:00Z');

		const type = typeWithPnpmTargets();
		const initialConfig = loadConfig(patchesDir);
		if (initialConfig === null) throw new Error('missing fixture config');

		const started = startCycle({
			patchesDir,
			forkDir: upstream.dir,
			config: initialConfig,
			type,
			target: 't2-pnpm'
		});
		expect(started.phase).toBe('apply');

		const configAfterStart = loadConfig(patchesDir);
		if (configAfterStart === null) throw new Error('missing config after start');
		const resolution = { path: upstream.dir, source: 'flag' as const, exists: true, warning: null };

		const silentStreams = { writeOut: () => undefined, writeErr: () => undefined };
		const makeOut = () => new Output({ command: 'cycle continue', version: '1.0.0', jsonMode: true, streams: silentStreams });

		// Run apply -> stops in resolve with package.json conflict and package-lock.json target-deleted
		const applied = await continueCycle({
			patchesDir,
			resolution,
			config: configAfterStart,
			type,
			ci: true,
			out: makeOut()
		});
		expect(applied.state?.phase).toBe('resolve');
		expect(applied.state?.artifacts.conflict).toContain('delta/overlays/package.json.overlay.json');
		expect(applied.state?.artifacts['target-deleted']).toContain('delta/overlays/package-lock.json.overlay.json');

		const record = readCycleApplyRecord(patchesDir);
		if (record === null) throw new Error('missing apply record');
		const causeOf = (artifact: string) =>
			record.causes.find((entry) => entry.artifactPath === artifact)?.cause ?? { sha: targetSha, approx: true };

		// Human migrates the pair: update package.json overlay, delete package-lock overlay, add pnpm-lock overlay
		writeFileSync(
			join(patchesDir, 'delta', 'overlays', 'package.json.overlay.json'),
			serializeOverlay({
				codkitOverlay: OVERLAY_SCHEMA_VERSION,
				id: 'CK-build-011',
				target: 'package.json',
				type: 'modify',
				category: 'own',
				owner: 'product',
				reason: 'remove obsolete dependency',
				link: 'none',
				cause: 'none',
				pin: `t2-pnpm@${targetSha}`,
				contractTests: ['build.guard.deps'],
				operations: [{ op: 'remove', path: ['dependencies', 'obsolete'], expectUpstream: '2.0.0' }]
			}),
			'utf8'
		);
		rmSync(join(patchesDir, 'delta', 'overlays', 'package-lock.json.overlay.json'));
		writeFileSync(
			join(patchesDir, 'delta', 'overlays', 'pnpm-lock.yaml.overlay.json'),
			serializeOverlay({
				codkitOverlay: OVERLAY_SCHEMA_VERSION,
				id: 'CK-build-012',
				target: 'pnpm-lock.yaml',
				format: 'yaml',
				type: 'modify',
				category: 'own',
				owner: 'product',
				reason: 'prune obsolete dependency from pnpm lockfile',
				link: 'none',
				cause: 'none',
				pin: `t2-pnpm@${targetSha}`,
				contractTests: ['build.guard.deps'],
				operations: [
					{
						op: 'pnpm-prune',
						path: ['importers', '.', 'dependencies', 'obsolete'],
						expectUpstream: { specifier: '2.0.0', version: '2.0.0' }
					}
				]
			}),
			'utf8'
		);

		appendCycleJournalEntry(patchesDir, 't2-pnpm', {
			codkitCycleJournal: 1,
			ts: '2026-02-03T00:00:01.000Z',
			artifact: 'delta/overlays/package.json.overlay.json',
			outcome: 'conflict',
			resolution: 'updated expectUpstream for t2-pnpm',
			cause: causeOf('delta/overlays/package.json.overlay.json'),
			by: 'human',
			verified: [{ command: 'codkit overlay check package.json', exitCode: 0 }]
		});
		appendCycleJournalEntry(patchesDir, 't2-pnpm', {
			codkitCycleJournal: 1,
			ts: '2026-02-03T00:00:02.000Z',
			artifact: 'delta/overlays/package-lock.json.overlay.json',
			outcome: 'target-deleted',
			resolution: 'replaced package-lock.json overlay with pnpm-lock.yaml overlay',
			cause: causeOf('delta/overlays/package-lock.json.overlay.json'),
			by: 'human',
			verified: [{ command: 'codkit overlay check pnpm-lock.yaml', exitCode: 0 }]
		});

		const resolved = await continueCycle({
			patchesDir,
			resolution,
			config: configAfterStart,
			type,
			ci: true,
			out: makeOut()
		});
		expect(resolved.status).toBe('advanced');
		expect(resolved.state?.resolved).toContain('delta/overlays/package.json.overlay.json');
		expect(resolved.state?.resolved).toContain('delta/overlays/package-lock.json.overlay.json');

		// Verify the atomic resolve commit contains all 3 overlay paths
		const committed = fixtureGit(patchesDir, ['show', '--name-status', '--format=', 'HEAD']).stdout;
		expect(committed).toContain('M\tdelta/overlays/package.json.overlay.json');
		expect(committed).toContain('D\tdelta/overlays/package-lock.json.overlay.json');
		expect(committed).toContain('A\tdelta/overlays/pnpm-lock.yaml.overlay.json');

		// Active-cycle follow-up: add pnpm-workspace.yaml overlay + pnpm-prune-importer on the cycle branch,
		// verify drift checks and runVerify, and advance continueCycle out of resolve cleanly.
		const wsOverlayDoc = {
			codkitOverlay: OVERLAY_SCHEMA_VERSION,
			id: 'CK-build-018',
			target: 'pnpm-workspace.yaml',
			format: 'yaml' as const,
			type: 'modify',
			category: 'own',
			owner: 'product',
			reason: 'exclude copilot workspace member',
			link: 'none',
			cause: 'none',
			pin: `t2-pnpm@${targetSha}`,
			contractTests: ['build.guard.deps'],
			operations: [{ op: 'remove-from-array' as const, path: ['packages'], value: 'extensions/copilot' }]
		};
		const updatedLockDoc = {
			codkitOverlay: OVERLAY_SCHEMA_VERSION,
			id: 'CK-build-012',
			target: 'pnpm-lock.yaml',
			format: 'yaml' as const,
			type: 'modify',
			category: 'own',
			owner: 'product',
			reason: 'prune obsolete dependency and excluded workspace importer',
			link: 'none',
			cause: 'none',
			pin: `t2-pnpm@${targetSha}`,
			contractTests: ['build.guard.deps'],
			operations: [
				{
					op: 'pnpm-prune' as const,
					path: ['importers', '.', 'dependencies', 'obsolete'],
					expectUpstream: { specifier: '2.0.0', version: '2.0.0' }
				},
				{
					op: 'pnpm-prune-importer' as const,
					path: ['importers', 'extensions/copilot'],
					expectUpstream: { $present: true }
				}
			]
		};
		writeFileSync(join(patchesDir, 'delta', 'overlays', 'pnpm-workspace.yaml.overlay.json'), serializeOverlay(wsOverlayDoc), 'utf8');
		writeFileSync(join(patchesDir, 'delta', 'overlays', 'pnpm-lock.yaml.overlay.json'), serializeOverlay(updatedLockDoc), 'utf8');
		fixtureCommit(patchesDir, 'feat(cycle): exclude copilot workspace member', '2026-02-03T00:01:00Z');

		// Pin drift checks pass for existing entries and report drift for missing workspace member / missing importer
		const wsClean = checkOverlay(
			{ ...wsOverlayDoc, artifactPath: 'delta/overlays/pnpm-workspace.yaml.overlay.json' },
			{ type, treeDir: upstream.dir, pinSha: targetSha, pinOnly: true }
		);
		expect(wsClean.drift).toEqual([]);
		const wsDrift = checkOverlay(
			{
				...wsOverlayDoc,
				operations: [{ op: 'remove-from-array', path: ['packages'], value: 'extensions/absent' }],
				artifactPath: 'delta/overlays/pnpm-workspace.yaml.overlay.json'
			},
			{ type, treeDir: upstream.dir, pinSha: targetSha, pinOnly: true }
		);
		expect(wsDrift.drift).toHaveLength(1);
		expect(wsDrift.drift[0]?.missingElement).toBe(true);

		const lockDrift = checkOverlay(
			{
				...updatedLockDoc,
				operations: [{ op: 'pnpm-prune-importer', path: ['importers', 'extensions/absent'] }],
				artifactPath: 'delta/overlays/pnpm-lock.yaml.overlay.json'
			},
			{ type, treeDir: upstream.dir, pinSha: targetSha, pinOnly: true }
		);
		expect(lockDrift.drift).toHaveLength(1);

		const verified = runVerify({
			patchesDir,
			resolution,
			config: configAfterStart,
			type
		});
		expect(verified.findings.filter((finding) => finding.code !== 'GUARD-MISSING')).toEqual([]);

		const afterResolve = await continueCycle({
			patchesDir,
			resolution,
			config: configAfterStart,
			type,
			ci: true,
			out: makeOut()
		});
		expect(afterResolve.status).toBe('advanced');
		expect(afterResolve.state?.phase).toBe('deps-advisory');
	});
});
