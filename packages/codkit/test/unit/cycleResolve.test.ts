/** @scope spec://codkit/modules/codkit/PROP-009#phases */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { CodkitConfig } from '../../src/lib/configFile.ts';
import { loadConfig } from '../../src/lib/configFile.ts';
import { commitCycleAtom } from '../../src/lib/cycleCommit.ts';
import { serializeCycleJournalEntry, type CycleJournalEntry } from '../../src/lib/cycleJournal.ts';
import {
	planCycleResolve,
	runCycleResolve,
	nodeCycleResolvePatchAdapter,
	type CycleResolveArtifact,
	type CycleResolveOptions,
	type CycleResolveRuntime
} from '../../src/lib/cycleResolve.ts';
import { cycleResolveTreeCurrent } from '../../src/lib/cycleResolveCurrent.ts';
import type { CycleState } from '../../src/lib/cycleState.ts';
import { deltaFingerprint, treeId } from '../../src/lib/fingerprint.ts';
import { Output } from '../../src/lib/jsonOut.ts';
import { acquireLock } from '../../src/lib/lock.ts';
import { OVERLAY_SCHEMA_VERSION, serializeOverlay } from '../../src/lib/layers/overlay.ts';
import { runSave } from '../../src/lib/saveEngine.ts';
import { readTreeCache, readTreeMark } from '../../src/lib/treeCache.ts';
import { EXAMPLE_PART_PATH, fixtureGit, fixtureCommit } from '../fixtures/makeUpstream.ts';
import { PATCH_FILE_NAME, PATCH_ID } from '../fixtures/makePatchSet.ts';
import { makeCliFixture } from '../support/cliFixture.ts';
import { cleanupTempRoots, makeTempRoot } from '../support/tmp.ts';
import { projectType as stubProjectType } from '../fixtures/stubType.ts';

const TAG = '1.135.0';
const CAUSE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const PATCH = 'delta/patches/conflict.ckpatch';
const TARGET = 'src/conflict.ts';
const JOURNAL = `cycle/log/${TAG}.jsonl`;

type Dirt = { status: string; path: string };
type Harness = {
	options: CycleResolveOptions;
	treeDirt: Dirt[];
	patchsetDirt: Dirt[];
	proof: Set<string>;
	saves: Array<{ paths: readonly string[]; commit: boolean }>;
	written: CycleState[];
	release: () => void;
};

function state(
	blockers: Partial<Record<'conflict' | 'target-deleted' | 'rule-broken' | 'contract-failed', readonly string[]>> = {}
): CycleState {
	return {
		codkitCycleState: 2,
		sourcePin: { tag: '1.134.0', sha: '1'.repeat(40), date: '2026-08-06' },
		targetPin: { tag: TAG, sha: '2'.repeat(40), date: '2026-08-13' },
		branch: `codkit/cycle/${TAG}`,
		startedAt: '2026-08-31T18:00:00.000Z',
		updatedAt: '2026-08-31T18:00:00.000Z',
		phase: 'resolve',
		nextAction: 'resolve every blocker',
		transaction: null,
		artifacts: {
			clean: [],
			shifted: [],
			merged: [],
			conflict: [...(blockers.conflict ?? [PATCH])],
			'target-deleted': [...(blockers['target-deleted'] ?? [])],
			'target-renamed': [],
			'rule-broken': [...(blockers['rule-broken'] ?? [])],
			'contract-failed': [...(blockers['contract-failed'] ?? [])]
		},
		resolved: [],
		renames: []
	};
}

function entry(
	artifact = PATCH,
	outcome: CycleJournalEntry['outcome'] = 'conflict',
	exitCode = 0,
	ts = '2026-08-31T18:01:02.000Z'
): CycleJournalEntry {
	return {
		codkitCycleJournal: 1,
		ts,
		artifact,
		outcome,
		resolution: `resolved ${artifact}`,
		cause: { sha: CAUSE, approx: false },
		by: 'agent:test',
		verified: [{ command: 'bin/codkit verify', exitCode }]
	};
}

function patchArtifact(path = PATCH, target = TARGET): CycleResolveArtifact {
	return {
		artifactPath: path,
		artifactId: 'CK-test-001',
		kind: 'patch',
		outcome: 'conflict',
		cause: { sha: CAUSE, approx: false },
		targetPath: target,
		patchesPaths: [path]
	};
}

function harness(
	overrides: {
		state?: CycleState;
		journal?: CycleJournalEntry[];
		artifacts?: CycleResolveArtifact[];
		treeText?: string;
		treeDirt?: Dirt[];
		patchsetDirt?: Dirt[];
		proved?: string[];
	} = {}
): Harness {
	const patchesDir = makeTempRoot('cycle-resolve-patchset');
	const tree = makeTempRoot('cycle-resolve-tree');
	const current = overrides.state ?? state();
	const config: CodkitConfig = {
		codkitConfig: 2,
		pin: current.targetPin,
		upstreamAnchorCommit: current.sourcePin.sha,
		type: 'stub',
		typeConfig: { ownRoot: 'source/own' },
		generatedBranchPrefix: 'codkit/applied/',
		cycleBranchPrefix: 'codkit/cycle/',
		releaseRefPrefix: 'codkit/release/',
		publishRemoteUrl: null,
		buildWatchFile: null,
		conventionsExtensionFile: null
	};
	const cycle = acquireLock(patchesDir, 'cycle-global', 'cycle continue');
	const treeLock = acquireLock(patchesDir, treeId(tree), 'cycle continue', undefined, cycle);
	const treeDirt = [...(overrides.treeDirt ?? [{ status: ' M', path: TARGET }])];
	const patchsetDirt = [...(overrides.patchsetDirt ?? [{ status: '??', path: JOURNAL }])];
	const proof = new Set(overrides.proved ?? []);
	const saves: Harness['saves'] = [];
	const written: CycleState[] = [];
	const treeText = overrides.treeText ?? 'resolved\n';
	const runtime: CycleResolveRuntime = {
		status(root) {
			return root === tree ? treeDirt : patchsetDirt;
		},
		head: () => HEAD,
		branch: () => current.branch,
		treeBytes: (_root, path) => (path === TARGET || path.endsWith('.ts') ? Buffer.from(treeText) : null),
		writeState(_root, next) {
			written.push(next);
			if (!patchsetDirt.some((item) => item.path === 'cycle/state.json')) patchsetDirt.push({ status: ' M', path: 'cycle/state.json' });
		},
		patch: {
			extract(save) {
				saves.push({ paths: save.paths, commit: save.commit });
				for (const override of save.patchHeaderOverrides ?? []) {
					proof.add(override.artifactPath);
					if (!patchsetDirt.some((item) => item.path === override.artifactPath))
						patchsetDirt.push({ status: ' M', path: override.artifactPath });
				}
				return {
					exitCode: 0,
					status: 'saved',
					files: [],
					own: { copied: 0, removed: 0, kept: 0, total: 0 },
					branch: '',
					branchTip: null,
					commit: null,
					consumedRef: null
				};
			},
			prove: (_options, artifact) => proof.has(artifact.artifactPath)
		},
		treeCurrent: () => true,
		recoverTree: () => {}
	};
	const output = new Output({ command: 'cycle continue', version: 'test', jsonMode: true, streams: { writeOut() {}, writeErr() {} } });
	return {
		options: {
			patchesDir,
			resolution: { path: tree, source: 'settings', exists: true, warning: null },
			config,
			type: stubProjectType,
			state: current,
			journal: overrides.journal ?? [entry()],
			artifacts: overrides.artifacts ?? [patchArtifact()],
			locks: { cycle, tree: treeLock },
			out: output,
			runtime
		},
		treeDirt,
		patchsetDirt,
		proof,
		saves,
		written,
		release() {
			treeLock.release();
			cycle.release();
		}
	};
}

function use<T>(current: Harness, body: (fixture: Harness) => T): T {
	try {
		return body(current);
	} finally {
		current.release();
	}
}

describe('cycle resolve production adapter', () => {
	afterAll(cleanupTempRoots);

	it('retires a conflict patch only when its target is the exact target-pin blob', () => {
		const artifact = { ...patchArtifact(), patchsetSnapshots: [{ path: PATCH, sha256: null }] };
		use(harness({ artifacts: [artifact], patchsetDirt: [{ path: PATCH, status: ' D' }] }), (current) => {
			const tree = current.options.resolution.path;
			fixtureGit(tree, ['init', '--quiet', '--initial-branch=main', '.']);
			mkdirSync(dirname(join(tree, TARGET)), { recursive: true });
			writeFileSync(join(tree, TARGET), 'resolved\n');
			const sha = fixtureCommit(tree, 'fixture: upstream target', '2026-08-13T00:00:00Z');
			const pin = { ...current.options.state.targetPin, sha };
			const options = {
				...current.options,
				config: { ...current.options.config, pin },
				state: { ...current.options.state, targetPin: pin }
			};
			const result = runCycleResolve(options);
			expect(result.state.resolved).toContain(PATCH);
			expect(result.commit?.paths).toEqual(['cycle/state.json', PATCH]);
			expect(current.saves).toEqual([]);
			const unsafe = { ...options, runtime: { ...options.runtime, treeBytes: () => Buffer.from('unrecorded logic\n') } };
			expect(planCycleResolve(unsafe).plans[0]?.status).toBe('tree-change-missing');
		});
	});

	it('commits both coupled overlays atomically and requires every partner journal', () => {
		const paths = ['delta/overlays/manifest.json.overlay.json', 'delta/overlays/manifest-lock.json.overlay.json'];
		const artifacts: CycleResolveArtifact[] = paths.map((artifactPath, index) => ({
			artifactPath,
			artifactId: `CK-test-00${index + 1}`,
			kind: 'overlay',
			outcome: 'conflict',
			cause: { sha: CAUSE, approx: false },
			patchesPaths: paths,
			patchsetSnapshots: paths.map((path) => ({ path, sha256: null }))
		}));
		use(
			harness({
				state: state({ conflict: paths }),
				artifacts,
				journal: paths.map((path) => entry(path)),
				treeDirt: [],
				patchsetDirt: paths.map((path) => ({ path, status: ' D' }))
			}),
			(current) => {
				const missing = planCycleResolve({ ...current.options, journal: [entry(paths[0])] });
				expect(missing.plans.every((plan) => plan.status === 'journal-missing')).toBe(true);
				const red = planCycleResolve({ ...current.options, journal: [entry(paths[0]), entry(paths[1], 'conflict', 1)] });
				expect(red.status).toBe('blocked');
				const result = runCycleResolve(current.options);
				expect(result.state.resolved).toEqual([...paths].sort());
				expect(result.commit?.paths).toEqual(['cycle/state.json', ...[...paths].sort()]);
				expect(current.saves).toEqual([]);
			}
		);
	});

	it('accepts exact declared own-extension deliveries but blocks edits and extra files', () => {
		use(harness({ treeDirt: [], patchsetDirt: [], state: { ...state(), resolved: [PATCH] }, proved: [PATCH] }), (current) => {
			const manifest = join(current.options.patchesDir, 'delta/own/patchset.delta.json');
			mkdirSync(dirname(manifest), { recursive: true });
			writeFileSync(
				manifest,
				JSON.stringify({
					codkitOwnManifest: 2,
					extensions: [{ id: 'CK-test-001', name: 'owned', owner: 'test', reason: 'test', pin: TAG, contractTests: [] }]
				})
			);
			const source = join(current.options.patchesDir, 'delta/own-extensions/owned/package.json');
			const delivered = join(current.options.resolution.path, 'addons/owned/package.json');
			for (const path of [source, delivered]) {
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, '{"name":"owned"}');
			}
			current.treeDirt.push({ status: '??', path: 'addons/owned/package.json' });
			expect(runCycleResolve(current.options).status).toBe('complete');
			writeFileSync(delivered, '{"name":"edited"}');
			expect(() => runCycleResolve(current.options)).toThrow(/unknown fork dirt/);
			writeFileSync(delivered, '{"name":"owned"}');
			current.treeDirt.push({ status: '??', path: 'addons/owned/extra.json' });
			expect(() => runCycleResolve(current.options)).toThrow(/unknown fork dirt/);
		});
	});

	it('uses only the latest matching all-green journal event', () =>
		use(harness({ journal: [entry(), entry(PATCH, 'conflict', 1)] }), ({ options }) => {
			expect(planCycleResolve(options).plans[0]?.status).toBe('journal-red');
		}));

	it.each([
		[{ sha: 'c'.repeat(40), approx: false }, 'sha'],
		[{ sha: CAUSE, approx: true }, 'approx']
	] as const)('rejects a latest journal whose immutable cause differs by %s', (cause, _label) =>
		use(harness({ journal: [{ ...entry(), cause }] }), ({ options }) => {
			expect(planCycleResolve(options).plans[0]?.status).toBe('journal-cause-mismatch');
		})
	);

	it('reports missing and wrong latest journal proofs across the full blocker list', () => {
		const rule = 'delta/rules/broken.ckrule.json';
		const current = state({ conflict: [PATCH], 'rule-broken': [rule] });
		const artifacts: CycleResolveArtifact[] = [
			patchArtifact(),
			{
				artifactPath: rule,
				artifactId: 'CK-test-002',
				kind: 'rule',
				outcome: 'rule-broken',
				cause: { sha: CAUSE, approx: false },
				patchesPaths: [rule],
				patchsetSnapshots: [{ path: rule, sha256: null }]
			}
		];
		use(harness({ state: current, artifacts, journal: [entry(PATCH, 'merged')] }), ({ options }) => {
			expect(planCycleResolve(options).plans.map((plan) => plan.status)).toEqual(['journal-mismatch', 'journal-missing']);
		});
	});

	it('keeps standard conflict markers red and never calls save', () =>
		use(harness({ treeText: '<<<<<<< ours\na\n||||||| base\nb\n=======\nc\n>>>>>>> theirs\n' }), (current) => {
			expect(runCycleResolve(current.options).plans[0]?.status).toBe('markers-remain');
			expect(current.saves).toEqual([]);
		}));

	it('extracts an exact target, marks state and emits the exact Cause/Cycle commit request', () =>
		use(harness(), (current) => {
			const result = runCycleResolve(current.options);
			expect(current.saves).toEqual([{ paths: [TARGET], commit: false }]);
			expect(result.status).toBe('commit-ready');
			expect(result.state.resolved).toEqual([PATCH]);
			expect(result.commit).toMatchObject({
				expectedBranch: `codkit/cycle/${TAG}`,
				expectedParent: HEAD,
				targetTag: TAG,
				cause: CAUSE,
				timestamp: '2026-08-31T18:01:02.000Z',
				paths: [JOURNAL, 'cycle/state.json', PATCH]
			});
		}));

	it('resumes after save-before-state/commit from exact artifact and tree facts', () =>
		use(
			harness({
				treeDirt: [],
				patchsetDirt: [
					{ status: ' M', path: PATCH },
					{ status: '??', path: JOURNAL }
				],
				proved: [PATCH]
			}),
			(current) => {
				const result = runCycleResolve(current.options);
				expect(current.saves).toEqual([]);
				expect(current.written).toHaveLength(1);
				expect(result.commit?.paths).toEqual([JOURNAL, 'cycle/state.json', PATCH]);
			}
		));

	it('resumes a state-written atom without selecting journal-only dirt as another fix', () => {
		const currentState = { ...state(), resolved: [PATCH] };
		use(
			harness({
				state: currentState,
				treeDirt: [],
				patchsetDirt: [
					{ status: ' M', path: PATCH },
					{ status: ' M', path: 'cycle/state.json' }
				],
				proved: [PATCH]
			}),
			(current) => expect(runCycleResolve(current.options).commit?.paths).toEqual(['cycle/state.json', PATCH])
		);
	});

	it('requires explicit patchset changes for deleted/rule/resource/overlay-style blockers', () => {
		const deleted = 'delta/resources/files/logo.bin';
		const current = state({ conflict: [], 'target-deleted': [deleted] });
		const artifact: CycleResolveArtifact = {
			artifactPath: deleted,
			artifactId: 'CK-resource-001',
			kind: 'resource',
			outcome: 'target-deleted',
			cause: { sha: CAUSE, approx: false },
			patchesPaths: [deleted, 'delta/resources/map.json'],
			patchsetSnapshots: [
				{ path: deleted, sha256: null },
				{ path: 'delta/resources/map.json', sha256: null }
			]
		};
		use(harness({ state: current, artifacts: [artifact], journal: [entry(deleted, 'target-deleted')], treeDirt: [] }), ({ options }) => {
			expect(planCycleResolve(options).plans[0]).toMatchObject({ status: 'patchset-change-missing' });
		});
	});

	it('prepares a non-patch atom only when every explicit path changed', () => {
		const rule = 'delta/rules/broken.ckrule.json';
		const current = state({ conflict: [], 'rule-broken': [rule] });
		const artifact: CycleResolveArtifact = {
			artifactPath: rule,
			artifactId: 'CK-rule-001',
			kind: 'rule',
			outcome: 'rule-broken',
			cause: { sha: CAUSE, approx: false },
			patchesPaths: [rule],
			patchsetSnapshots: [{ path: rule, sha256: null }]
		};
		use(
			harness({
				state: current,
				artifacts: [artifact],
				journal: [entry(rule, 'rule-broken')],
				treeDirt: [],
				patchsetDirt: [
					{ status: ' M', path: rule },
					{ status: '??', path: JOURNAL }
				]
			}),
			(currentHarness) => {
				const result = runCycleResolve(currentHarness.options);
				expect(currentHarness.saves).toEqual([]);
				expect(result.commit?.cause).toBe(CAUSE);
				expect(result.commit?.paths).toEqual([JOURNAL, 'cycle/state.json', rule]);
			}
		);
	});

	it('reports all blockers instead of stopping at the first red one', () => {
		const second = 'delta/patches/second.ckpatch';
		const current = state({ conflict: [PATCH, second] });
		use(
			harness({
				state: current,
				artifacts: [patchArtifact(), patchArtifact(second, 'src/second.ts')],
				journal: [entry(), entry(second)],
				treeText: '<<<<<<< still red\n'
			}),
			({ options }) => expect(planCycleResolve(options).plans.map((plan) => plan.artifactPath)).toEqual([PATCH, second])
		);
	});

	it('makes unrelated tree or staged patchset dirt a deterministic blocker', () => {
		use(
			harness({ treeDirt: [{ status: ' M', path: 'src/unknown.ts' }], patchsetDirt: [{ status: 'M ', path: JOURNAL }] }),
			({ options }) => {
				const result = planCycleResolve(options);
				expect(result.status).toBe('blocked');
				expect(result.plans[0]?.status).toBe('unknown-dirt');
			}
		);
	});

	it('runs two real-Git conflict atoms and reconciles only after both exact patches are committed', () => {
		const fixture = makeCliFixture('cycle-resolve-real-two');
		const util = 'source/base/common/util.ts';
		const utilPatch = 'delta/patches/source__base__common__util.ts.ckpatch';
		const utilId = 'CK-base-977';
		expect(fixture.run(['load']).status).toBe(0);
		expect(
			fixture.run(['marker', 'new', util, '--id', utilId, '--type', 'hook', '--owner', 'shell-core', '--reason', 'resolve test']).status
		).toBe(0);
		writeFileSync(fixture.treePath(util), blockBody(readFileSync(fixture.treePath(util), 'utf8'), utilId, '\t// original util body'));
		expect(fixture.run(['save', '--commit']).status).toBe(0);

		const config = loadConfig(fixture.patchesDir);
		if (config === null) throw new Error('missing fixture config');
		writeFileSync(fixture.patchesPath('.git/info/exclude'), '\n.codkit/\n', { flag: 'a' });
		const branch = `${config.cycleBranchPrefix}${config.pin.tag}`;
		expect(fixture.patchGit(['switch', '--quiet', '-c', branch]).status).toBe(0);
		writeFileSync(fixture.treePath(util), blockBody(readFileSync(fixture.treePath(util), 'utf8'), utilId, '\t// resolved util body'));
		writeFileSync(
			fixture.treePath(EXAMPLE_PART_PATH),
			blockBody(readFileSync(fixture.treePath(EXAMPLE_PART_PATH), 'utf8'), PATCH_ID, '\t\t// resolved example body')
		);
		const examplePatch = `delta/patches/${PATCH_FILE_NAME}`;
		let current: CycleState = {
			...state({ conflict: [utilPatch, examplePatch] }),
			sourcePin: config.pin,
			targetPin: config.pin,
			branch
		};
		const artifacts: CycleResolveArtifact[] = [
			{
				artifactPath: utilPatch,
				artifactId: utilId,
				kind: 'patch',
				outcome: 'conflict',
				cause: { sha: config.pin.sha, approx: false },
				targetPath: util,
				patchesPaths: [utilPatch]
			},
			{
				artifactPath: examplePatch,
				artifactId: PATCH_ID,
				kind: 'patch',
				outcome: 'conflict',
				cause: { sha: config.pin.sha, approx: false },
				targetPath: EXAMPLE_PART_PATH,
				patchesPaths: [examplePatch]
			}
		];
		const journal = artifacts.map((artifact, index) => ({
			...entry(artifact.artifactPath, 'conflict', 0, `2026-08-31T18:02:0${index}.000Z`),
			cause: artifact.cause
		}));
		const journalFile = fixture.patchesPath(`cycle/log/${config.pin.tag}.jsonl`);
		mkdirSync(dirname(journalFile), { recursive: true });
		writeFileSync(journalFile, journal.map(serializeCycleJournalEntry).join(''));
		const cycle = acquireLock(fixture.patchesDir, 'cycle-global', 'cycle continue');
		const tree = acquireLock(fixture.patchesDir, treeId(fixture.treeDir), 'cycle continue', undefined, cycle);
		try {
			const base = {
				patchesDir: fixture.patchesDir,
				resolution: { path: fixture.treeDir, source: 'flag', exists: true, warning: null } as const,
				config,
				type: stubProjectType,
				journal,
				artifacts,
				locks: { cycle, tree },
				out: quietOutput()
			};
			const first = runCycleResolve({ ...base, state: current });
			if (first.commit === null) throw new Error(`first commit request missing: ${JSON.stringify(first.plans)}`);
			expect(commitCycleAtom(first.commit).status).toBe('committed');
			current = first.state;
			const second = runCycleResolve({ ...base, state: current });
			if (second.commit === null) throw new Error('second commit request missing');
			expect(commitCycleAtom(second.commit).status).toBe('committed');
			current = second.state;
			const completed = runCycleResolve({ ...base, state: current });
			expect(completed.status).toBe('complete');
			expect(fixture.git(['status', '--porcelain']).stdout).toBe('');
			const fingerprint = deltaFingerprint(fixture.patchesDir, config.pin.sha);
			expect(readTreeMark(fixture.treeDir)?.deltaFingerprint).toBe(fingerprint);
			expect(readTreeCache(fixture.patchesDir, treeId(fixture.treeDir))?.deltaFingerprint).toBe(fingerprint);
			for (const artifact of artifacts) {
				const header = readFileSync(join(fixture.patchesDir, artifact.artifactPath), 'utf8');
				expect(header).toContain(`# cause: ${config.pin.sha}`);
				expect(header).toContain(`# pin: ${config.pin.tag}@${config.pin.sha}`);
			}
		} finally {
			tree.release();
			cycle.release();
		}
	});

	it('reconciles resolved conflict atoms when resolve also committed a patchset-edited own file and a new overlay', () => {
		const fixture = makeCliFixture('cycle-resolve-patchset-edited-own');
		const util = 'source/base/common/util.ts';
		const utilPatch = 'delta/patches/source__base__common__util.ts.ckpatch';
		const utilId = 'CK-base-978';
		expect(fixture.run(['load']).status).toBe(0);
		expect(
			fixture.run(['marker', 'new', util, '--id', utilId, '--type', 'hook', '--owner', 'shell-core', '--reason', 'resolve test']).status
		).toBe(0);
		writeFileSync(fixture.treePath(util), blockBody(readFileSync(fixture.treePath(util), 'utf8'), utilId, '\t// original util body'));
		expect(fixture.run(['save', '--commit']).status).toBe(0);

		const config = loadConfig(fixture.patchesDir);
		if (config === null) throw new Error('missing fixture config');
		writeFileSync(fixture.patchesPath('.git/info/exclude'), '\n.codkit/\n', { flag: 'a' });
		const branch = `${config.cycleBranchPrefix}${config.pin.tag}`;
		expect(fixture.patchGit(['switch', '--quiet', '-c', branch]).status).toBe(0);

		// Commit a patchset-side own edit (leaving the fork copy patchset-edited) and a new overlay during resolve.
		const updatedOwn = '// updated on cycle branch\nexport function hello(name: string): string {\n\treturn `hi ${name}`;\n}\n';
		writeFileSync(fixture.patchesPath('delta/own/hello.ts'), updatedOwn, 'utf8');
		mkdirSync(fixture.patchesPath('delta/overlays'), { recursive: true });
		writeFileSync(
			fixture.patchesPath('delta/overlays/package.json.overlay.json'),
			serializeOverlay({
				codkitOverlay: OVERLAY_SCHEMA_VERSION,
				id: 'CK-build-901',
				target: 'package.json',
				type: 'modify',
				category: 'own',
				owner: 'product',
				reason: 'overlay added during resolve',
				link: 'none',
				cause: 'none',
				pin: `${config.pin.tag}@${config.pin.sha}`,
				contractTests: ['build.guard.scripts'],
				operations: [
					{
						op: 'set',
						path: ['scripts', 'product-check'],
						value: 'node -e "process.exit(0)"',
						expectUpstream: { $absent: true }
					}
				]
			}),
			'utf8'
		);
		fixtureCommit(fixture.patchesDir, 'chore(cycle): update own doc and add overlay during resolve', '2026-08-31T18:01:30Z');

		writeFileSync(fixture.treePath(util), blockBody(readFileSync(fixture.treePath(util), 'utf8'), utilId, '\t// resolved util body'));
		writeFileSync(
			fixture.treePath(EXAMPLE_PART_PATH),
			blockBody(readFileSync(fixture.treePath(EXAMPLE_PART_PATH), 'utf8'), PATCH_ID, '\t\t// resolved example body')
		);
		const examplePatch = `delta/patches/${PATCH_FILE_NAME}`;
		let current: CycleState = {
			...state({ conflict: [utilPatch, examplePatch] }),
			sourcePin: config.pin,
			targetPin: config.pin,
			branch
		};
		const artifacts: CycleResolveArtifact[] = [
			{
				artifactPath: utilPatch,
				artifactId: utilId,
				kind: 'patch',
				outcome: 'conflict',
				cause: { sha: config.pin.sha, approx: false },
				targetPath: util,
				patchesPaths: [utilPatch]
			},
			{
				artifactPath: examplePatch,
				artifactId: PATCH_ID,
				kind: 'patch',
				outcome: 'conflict',
				cause: { sha: config.pin.sha, approx: false },
				targetPath: EXAMPLE_PART_PATH,
				patchesPaths: [examplePatch]
			}
		];
		const journal = artifacts.map((artifact, index) => ({
			...entry(artifact.artifactPath, 'conflict', 0, `2026-08-31T18:02:0${index}.000Z`),
			cause: artifact.cause
		}));
		const journalFile = fixture.patchesPath(`cycle/log/${config.pin.tag}.jsonl`);
		mkdirSync(dirname(journalFile), { recursive: true });
		writeFileSync(journalFile, journal.map(serializeCycleJournalEntry).join(''));
		const cycle = acquireLock(fixture.patchesDir, 'cycle-global', 'cycle continue');
		const tree = acquireLock(fixture.patchesDir, treeId(fixture.treeDir), 'cycle continue', undefined, cycle);
		try {
			const base = {
				patchesDir: fixture.patchesDir,
				resolution: { path: fixture.treeDir, source: 'flag', exists: true, warning: null } as const,
				config,
				type: stubProjectType,
				journal,
				artifacts,
				locks: { cycle, tree },
				out: quietOutput()
			};
			const first = runCycleResolve({ ...base, state: current });
			if (first.commit === null) throw new Error(`first commit request missing: ${JSON.stringify(first.plans)}`);
			expect(commitCycleAtom(first.commit).status).toBe('committed');
			current = first.state;
			const second = runCycleResolve({ ...base, state: current });
			if (second.commit === null) throw new Error('second commit request missing');
			expect(commitCycleAtom(second.commit).status).toBe('committed');
			current = second.state;

			const completed = runCycleResolve({ ...base, state: current });
			expect(completed.status).toBe('complete');
			expect(fixture.git(['status', '--porcelain']).stdout).toBe('');
			expect(readFileSync(fixture.treePath('source/own/hello.ts'), 'utf8')).toBe(updatedOwn);
			const fingerprint = deltaFingerprint(fixture.patchesDir, config.pin.sha);
			expect(readTreeMark(fixture.treeDir)?.deltaFingerprint).toBe(fingerprint);
			expect(readTreeCache(fixture.patchesDir, treeId(fixture.treeDir))?.deltaFingerprint).toBe(fingerprint);
		} finally {
			tree.release();
			cycle.release();
		}
	});

	it('still refuses final reconciliation when an own file has unextracted edits in the fork tree', () => {
		const fixture = makeCliFixture('cycle-resolve-tree-edited-own');
		const util = 'source/base/common/util.ts';
		const utilPatch = 'delta/patches/source__base__common__util.ts.ckpatch';
		const utilId = 'CK-base-979';
		expect(fixture.run(['load']).status).toBe(0);
		expect(
			fixture.run(['marker', 'new', util, '--id', utilId, '--type', 'hook', '--owner', 'shell-core', '--reason', 'resolve test']).status
		).toBe(0);
		writeFileSync(fixture.treePath(util), blockBody(readFileSync(fixture.treePath(util), 'utf8'), utilId, '\t// original util body'));
		expect(fixture.run(['save', '--commit']).status).toBe(0);

		const config = loadConfig(fixture.patchesDir);
		if (config === null) throw new Error('missing fixture config');
		writeFileSync(fixture.patchesPath('.git/info/exclude'), '\n.codkit/\n', { flag: 'a' });
		const branch = `${config.cycleBranchPrefix}${config.pin.tag}`;
		expect(fixture.patchGit(['switch', '--quiet', '-c', branch]).status).toBe(0);

		writeFileSync(fixture.treePath(util), blockBody(readFileSync(fixture.treePath(util), 'utf8'), utilId, '\t// resolved util body'));
		writeFileSync(
			fixture.treePath(EXAMPLE_PART_PATH),
			blockBody(readFileSync(fixture.treePath(EXAMPLE_PART_PATH), 'utf8'), PATCH_ID, '\t\t// resolved example body')
		);
		const unextractedOwn = '// unextracted work in fork tree\nexport function hello(name: string): string {\n\treturn name;\n}\n';
		writeFileSync(fixture.treePath('source/own/hello.ts'), unextractedOwn, 'utf8');

		const examplePatch = `delta/patches/${PATCH_FILE_NAME}`;
		let current: CycleState = {
			...state({ conflict: [utilPatch, examplePatch] }),
			sourcePin: config.pin,
			targetPin: config.pin,
			branch
		};
		const artifacts: CycleResolveArtifact[] = [
			{
				artifactPath: utilPatch,
				artifactId: utilId,
				kind: 'patch',
				outcome: 'conflict',
				cause: { sha: config.pin.sha, approx: false },
				targetPath: util,
				patchesPaths: [utilPatch]
			},
			{
				artifactPath: examplePatch,
				artifactId: PATCH_ID,
				kind: 'patch',
				outcome: 'conflict',
				cause: { sha: config.pin.sha, approx: false },
				targetPath: EXAMPLE_PART_PATH,
				patchesPaths: [examplePatch]
			}
		];
		const journal = artifacts.map((artifact, index) => ({
			...entry(artifact.artifactPath, 'conflict', 0, `2026-08-31T18:02:0${index}.000Z`),
			cause: artifact.cause
		}));
		const journalFile = fixture.patchesPath(`cycle/log/${config.pin.tag}.jsonl`);
		mkdirSync(dirname(journalFile), { recursive: true });
		writeFileSync(journalFile, journal.map(serializeCycleJournalEntry).join(''));
		const cycle = acquireLock(fixture.patchesDir, 'cycle-global', 'cycle continue');
		const tree = acquireLock(fixture.patchesDir, treeId(fixture.treeDir), 'cycle continue', undefined, cycle);
		try {
			const base = {
				patchesDir: fixture.patchesDir,
				resolution: { path: fixture.treeDir, source: 'flag', exists: true, warning: null } as const,
				config,
				type: stubProjectType,
				journal,
				artifacts,
				locks: { cycle, tree },
				out: quietOutput()
			};
			const first = runCycleResolve({ ...base, state: current });
			if (first.commit === null) throw new Error('first commit request missing');
			expect(commitCycleAtom(first.commit).status).toBe('committed');
			current = first.state;
			const second = runCycleResolve({ ...base, state: current });
			if (second.commit === null) throw new Error('second commit request missing');
			expect(commitCycleAtom(second.commit).status).toBe('committed');
			current = second.state;

			expect(() => runCycleResolve({ ...base, state: current })).toThrow(/final reconciliation did not produce zero dirt/);
			expect(readFileSync(fixture.treePath('source/own/hello.ts'), 'utf8')).toBe(unextractedOwn);
		} finally {
			tree.release();
			cycle.release();
		}
	});

	it('forced clean-tree recovery deletes a patchset-removed own file and refuses an unextracted tree-only own file', () => {
		const fixture = makeCliFixture('cycle-resolve-clean-own-delete');
		writeFileSync(fixture.patchesPath('delta/own/retire-me.ts'), 'export const retired = true;\n', 'utf8');
		fixtureCommit(fixture.patchesDir, 'fixture: add own file to retire', '2026-08-31T17:59:00Z');
		expect(fixture.run(['load']).status).toBe(0);
		expect(existsSync(fixture.treePath('source/own/retire-me.ts'))).toBe(true);

		const config = loadConfig(fixture.patchesDir);
		if (config === null) throw new Error('missing fixture config');
		writeFileSync(fixture.patchesPath('.git/info/exclude'), '\n.codkit/\n', { flag: 'a' });
		const branch = `${config.cycleBranchPrefix}${config.pin.tag}`;
		expect(fixture.patchGit(['switch', '--quiet', '-c', branch]).status).toBe(0);
		rmSync(fixture.patchesPath('delta/own/retire-me.ts'));
		fixtureCommit(fixture.patchesDir, 'chore(cycle): remove obsolete own file', '2026-08-31T18:01:00Z');

		const current: CycleState = {
			...state({ conflict: [] }),
			sourcePin: config.pin,
			targetPin: config.pin,
			branch
		};
		const cycle = acquireLock(fixture.patchesDir, 'cycle-global', 'cycle continue');
		const tree = acquireLock(fixture.patchesDir, treeId(fixture.treeDir), 'cycle continue', undefined, cycle);
		try {
			const base: CycleResolveOptions = {
				patchesDir: fixture.patchesDir,
				resolution: { path: fixture.treeDir, source: 'flag', exists: true, warning: null },
				config,
				type: stubProjectType,
				state: current,
				journal: [],
				artifacts: [],
				locks: { cycle, tree },
				out: quietOutput()
			};
			// Unextracted tree-only own file must still be refused and preserved.
			const localOwn = fixture.treePath('source/own/local-unextracted.ts');
			writeFileSync(localOwn, 'export const localOnly = true;\n', 'utf8');
			expect(() => runCycleResolve(base)).toThrow(/completely clean fork tree|DIRTY-TREE/);
			expect(readFileSync(localOwn, 'utf8')).toBe('export const localOnly = true;\n');
			rmSync(localOwn);

			// With only the patchset-deleted own file remaining, forced clean-tree recovery succeeds.
			const completed = runCycleResolve(base);
			expect(completed.status).toBe('complete');
			expect(existsSync(fixture.treePath('source/own/retire-me.ts'))).toBe(false);
			expect(cycleResolveTreeCurrent(fixture.patchesDir, base.resolution, config)).toBe(true);
		} finally {
			tree.release();
			cycle.release();
		}
	});

	it('resolves multiple unchanged contract-failed artifacts from one journal batch and still guards unknown dirt', () => {
		const fixture = makeCliFixture('cycle-resolve-contract-failed-unchanged');
		expect(fixture.run(['load']).status).toBe(0);
		const config = loadConfig(fixture.patchesDir);
		if (config === null) throw new Error('missing fixture config');
		writeFileSync(fixture.patchesPath('.git/info/exclude'), '\n.codkit/\n', { flag: 'a' });
		const branch = `${config.cycleBranchPrefix}${config.pin.tag}`;
		expect(fixture.patchGit(['switch', '--quiet', '-c', branch]).status).toBe(0);

		const overlayPath = 'delta/overlays/manifest.json.overlay.json';
		const ownManifestPath = 'delta/own/patchset.delta.json';
		const patchPath = `delta/patches/${PATCH_FILE_NAME}`;
		const digest = (rel: string) =>
			createHash('sha256')
				.update(readFileSync(fixture.patchesPath(rel)))
				.digest('hex');

		const artifacts: CycleResolveArtifact[] = [
			{
				artifactPath: overlayPath,
				artifactId: 'CK-product-001',
				kind: 'contract',
				outcome: 'contract-failed',
				cause: { sha: config.pin.sha, approx: true },
				patchesPaths: [overlayPath],
				patchsetSnapshots: [{ path: overlayPath, sha256: digest(overlayPath) }]
			},
			{
				artifactPath: ownManifestPath,
				artifactId: 'own-manifest',
				kind: 'contract',
				outcome: 'contract-failed',
				cause: { sha: config.pin.sha, approx: true },
				patchesPaths: [ownManifestPath],
				patchsetSnapshots: [{ path: ownManifestPath, sha256: digest(ownManifestPath) }]
			},
			{
				artifactPath: patchPath,
				artifactId: PATCH_ID,
				kind: 'contract',
				outcome: 'contract-failed',
				cause: { sha: config.pin.sha, approx: true },
				patchesPaths: [patchPath],
				patchsetSnapshots: [{ path: patchPath, sha256: digest(patchPath) }]
			}
		];
		let current: CycleState = {
			...state({ conflict: [], 'contract-failed': artifacts.map((item) => item.artifactPath) }),
			sourcePin: config.pin,
			targetPin: config.pin,
			branch
		};
		const journal = artifacts.map((artifact, index) => ({
			...entry(artifact.artifactPath, 'contract-failed', 0, `2026-08-31T18:03:0${index}.000Z`),
			cause: artifact.cause
		}));
		const journalPath = `cycle/log/${config.pin.tag}.jsonl`;
		const journalFile = fixture.patchesPath(journalPath);
		mkdirSync(dirname(journalFile), { recursive: true });
		writeFileSync(journalFile, journal.map(serializeCycleJournalEntry).join(''));

		const cycle = acquireLock(fixture.patchesDir, 'cycle-global', 'cycle continue');
		const tree = acquireLock(fixture.patchesDir, treeId(fixture.treeDir), 'cycle continue', undefined, cycle);
		try {
			const base = {
				patchesDir: fixture.patchesDir,
				resolution: { path: fixture.treeDir, source: 'flag', exists: true, warning: null } as const,
				config,
				type: stubProjectType,
				journal,
				artifacts,
				locks: { cycle, tree },
				out: quietOutput()
			};
			// Unrelated dirt must still block contract-failed resolution.
			writeFileSync(fixture.patchesPath('stray.txt'), 'untracked\n', 'utf8');
			expect(planCycleResolve({ ...base, state: current }).plans[0]?.status).toBe('unknown-dirt');
			rmSync(fixture.patchesPath('stray.txt'));

			// Advance through all 3 unchanged contract-failed atoms without synthetic diffs.
			const commitPaths: (readonly string[])[] = [];
			for (let step = 0; step < artifacts.length; step += 1) {
				const next = runCycleResolve({ ...base, state: current });
				expect(next.status).toBe('commit-ready');
				if (next.commit === null) throw new Error(`missing commit request on step ${step}`);
				commitPaths.push(next.commit.paths);
				// Simulate a crash after writing state on the final atom and verify resumption.
				if (step === artifacts.length - 1) {
					const resumed = runCycleResolve({ ...base, state: next.state });
					expect(resumed.status).toBe('commit-ready');
					expect(resumed.commit?.paths).toEqual(['cycle/state.json']);
				}
				expect(commitCycleAtom(next.commit).status).toBe('committed');
				current = next.state;
			}
			expect(commitPaths).toEqual([[journalPath, 'cycle/state.json'], ['cycle/state.json'], ['cycle/state.json']]);

			const completed = runCycleResolve({ ...base, state: current });
			expect(completed.status).toBe('complete');
			expect(fixture.patchGit(['status', '--porcelain']).stdout).toBe('');
			expect(fixture.git(['status', '--porcelain']).stdout).toBe('');
			expect(cycleResolveTreeCurrent(fixture.patchesDir, base.resolution, config)).toBe(true);
		} finally {
			tree.release();
			cycle.release();
		}
	});

	it('still commits an uncommitted patchset fix when a contract-failed artifact does have changes', () => {
		const ownFix = 'delta/own/hello.ts';
		const ownManifest = 'delta/own/patchset.delta.json';
		const current = state({ conflict: [], 'contract-failed': [ownManifest] });
		const artifact: CycleResolveArtifact = {
			artifactPath: ownManifest,
			artifactId: 'own-manifest',
			kind: 'contract',
			outcome: 'contract-failed',
			cause: { sha: CAUSE, approx: false },
			patchesPaths: [ownFix],
			patchsetSnapshots: [{ path: ownFix, sha256: null }]
		};
		use(
			harness({
				state: current,
				artifacts: [artifact],
				journal: [entry(ownManifest, 'contract-failed')],
				treeDirt: [],
				patchsetDirt: [
					{ status: ' M', path: ownFix },
					{ status: '??', path: JOURNAL }
				]
			}),
			(currentHarness) => {
				const result = runCycleResolve(currentHarness.options);
				expect(result.status).toBe('commit-ready');
				expect(result.commit?.paths).toEqual([JOURNAL, 'cycle/state.json', ownFix]);
			}
		);
	});

	it.each(['worktree-moved', 'mark-written'] as const)('recovers the real load crash window after %s', (checkpoint) => {
		const fixture = makeCliFixture(`cycle-resolve-crash-${checkpoint}`);
		expect(fixture.run(['load']).status).toBe(0);
		const config = loadConfig(fixture.patchesDir);
		if (config === null) throw new Error('missing fixture config');
		writeFileSync(fixture.patchesPath('.git/info/exclude'), '\n.codkit/\n', { flag: 'a' });
		const branch = `${config.cycleBranchPrefix}${config.pin.tag}`;
		expect(fixture.patchGit(['switch', '--quiet', '-c', branch]).status).toBe(0);
		writeFileSync(
			fixture.treePath(EXAMPLE_PART_PATH),
			blockBody(readFileSync(fixture.treePath(EXAMPLE_PART_PATH), 'utf8'), PATCH_ID, '\t\t// crash-window resolution')
		);
		const artifactPath = `delta/patches/${PATCH_FILE_NAME}`;
		const artifact: CycleResolveArtifact = {
			artifactPath,
			artifactId: PATCH_ID,
			kind: 'patch',
			outcome: 'conflict',
			cause: { sha: config.pin.sha, approx: false },
			targetPath: EXAMPLE_PART_PATH,
			patchesPaths: [artifactPath]
		};
		const current: CycleState = {
			...state({ conflict: [artifactPath] }),
			sourcePin: config.pin,
			targetPin: config.pin,
			branch
		};
		const journal = [{ ...entry(artifactPath), cause: artifact.cause }];
		const journalFile = fixture.patchesPath(`cycle/log/${config.pin.tag}.jsonl`);
		mkdirSync(dirname(journalFile), { recursive: true });
		writeFileSync(journalFile, journal.map(serializeCycleJournalEntry).join(''));
		const cycle = acquireLock(fixture.patchesDir, 'cycle-global', 'cycle continue');
		const tree = acquireLock(fixture.patchesDir, treeId(fixture.treeDir), 'cycle continue', undefined, cycle);
		try {
			const base: CycleResolveOptions = {
				patchesDir: fixture.patchesDir,
				resolution: { path: fixture.treeDir, source: 'flag', exists: true, warning: null },
				config,
				type: stubProjectType,
				state: current,
				journal,
				artifacts: [artifact],
				locks: { cycle, tree },
				out: quietOutput()
			};
			let failed = false;
			const patch = {
				extract(save: Parameters<typeof runSave>[0]) {
					return runSave({
						...save,
						syncCheckpoint(at) {
							if (!failed && at === checkpoint) {
								failed = true;
								throw new Error(`crash:${at}`);
							}
						}
					});
				},
				prove: nodeCycleResolvePatchAdapter.prove
			};
			expect(() => runCycleResolve({ ...base, runtime: { patch } })).toThrow(`crash:${checkpoint}`);
			expect(fixture.git(['status', '--porcelain']).stdout).toBe('');
			expect(cycleResolveTreeCurrent(fixture.patchesDir, base.resolution, config)).toBe(false);
			if (checkpoint === 'worktree-moved') {
				const ownPath = fixture.treePath('source/own/hello.ts');
				const ownBefore = readFileSync(ownPath);
				const humanBytes = Buffer.from(`${ownBefore.toString('utf8')}\n// ignored human work\n`);
				writeFileSync(ownPath, humanBytes);
				expect(() => runCycleResolve(base)).toThrow(/clean fork tree|DIRTY-TREE|dirt/i);
				expect(readFileSync(ownPath)).toEqual(humanBytes);
				writeFileSync(ownPath, ownBefore);
			}
			const resumed = runCycleResolve(base);
			expect(resumed.status).toBe('commit-ready');
			expect(cycleResolveTreeCurrent(fixture.patchesDir, base.resolution, config)).toBe(true);
		} finally {
			tree.release();
			cycle.release();
		}
	});
});

function blockBody(text: string, id: string, body: string): string {
	const begin = `// codkit:begin ${id}`;
	const end = `// codkit:end ${id}`;
	const beginAt = text.indexOf(begin);
	const endAt = text.indexOf(end, beginAt);
	if (beginAt < 0 || endAt < 0) throw new Error(`missing marker block ${id}`);
	const afterBegin = text.indexOf('\n', beginAt) + 1;
	return `${text.slice(0, afterBegin)}${body}\n${text.slice(endAt)}`;
}

function quietOutput(): Output {
	return new Output({ command: 'cycle continue', version: 'test', jsonMode: true, streams: { writeOut() {}, writeErr() {} } });
}
