// unit: materialized file and whole-directory pruning in delta/removed.json v2
// (PROP-005 sec. 10) plus .mjs guard test discovery in ownTestIds.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/lib/configFile.ts';
import { ownTestIds } from '../../src/lib/inventory.ts';
import { REMOVED_PATH, expandRemovedTargets, parseRemoved, serializeRemoved } from '../../src/lib/layers/removed.ts';
import { Output } from '../../src/lib/jsonOut.ts';
import { runSave } from '../../src/lib/saveEngine.ts';
import { runSync } from '../../src/lib/syncEngine.ts';
import { runVerify } from '../../src/lib/verifyEngine.ts';
import { makePatchSet } from '../fixtures/makePatchSet.ts';
import { fixtureCommit, fixtureGit, makeUpstream } from '../fixtures/makeUpstream.ts';
import { projectType as stubProjectType } from '../fixtures/stubType.ts';
import { cleanupTempRoots, makeTempRoot } from '../support/tmp.ts';

afterAll(() => {
	cleanupTempRoots();
});

function makeSilentOutput(command: string): { out: Output; logs: string[] } {
	const logs: string[] = [];
	const out = new Output({
		command,
		version: '1.1.0',
		jsonMode: false,
		streams: { writeOut: (s) => logs.push(s), writeErr: (s) => logs.push(s) }
	});
	return { out, logs };
}

describe('delta/removed.json v2 schema and materialized pruning', () => {
	it('validates v2 file/directory materialized entries and refuses unsafe or invalid shapes', () => {
		const doc = {
			codkitRemoved: 2,
			entries: [
				{
					id: 'CK-build-910',
					kind: 'directory',
					target: 'unwanted-subtree',
					how: 'pruned declaratively by delta/removed.json v2',
					owner: 'build',
					reason: 'strip non-permissive subproject from fork tree',
					link: 'none',
					pin: '1.135.0@' + 'a'.repeat(40),
					contractTests: ['guard.subtree.removed'],
					materialize: true
				}
			]
		};
		const parsed = parseRemoved(doc);
		expect(parsed.schemaVersion).toBe(2);
		expect(parsed.entries[0]?.kind).toBe('directory');
		expect(parsed.entries[0]?.materialize).toBe(true);
		expect(JSON.parse(serializeRemoved(parsed))).toEqual(doc);

		expect(() =>
			parseRemoved({
				codkitRemoved: 2,
				entries: [{ ...doc.entries[0], kind: 'setting', materialize: true }]
			})
		).toThrow('materialize is only supported');
		expect(() =>
			parseRemoved({
				codkitRemoved: 2,
				entries: [{ ...doc.entries[0], target: '../escape' }]
			})
		).toThrow('safe repository-relative path');
		expect(() =>
			parseRemoved({
				codkitRemoved: 2,
				entries: [{ ...doc.entries[0], target: 'unwanted-subtree/' }]
			})
		).toThrow('safe repository-relative path');

		expect(
			expandRemovedTargets(parsed.entries, [
				'package.json',
				'unwanted-subtree/LICENSE.md',
				'unwanted-subtree/nested/lib.rs',
				'unwanted-subtree-other/file.txt'
			])
		).toEqual(['unwanted-subtree/LICENSE.md', 'unwanted-subtree/nested/lib.rs']);
	});

	it('prunes declared files and whole directories on load, passes verify with .mjs guard, survives save, and refuses overlaps', () => {
		const upstreamDir = makeTempRoot('removed-prune-up');
		const baseUpstream = makeUpstream(upstreamDir);
		fixtureGit(upstreamDir, ['checkout', '--quiet', baseUpstream.t1.sha]);
		mkdirSync(join(upstreamDir, 'unwanted', 'nested'), { recursive: true });
		writeFileSync(join(upstreamDir, 'unwanted', 'LICENSE.md'), 'non-osi license\n', 'utf8');
		writeFileSync(join(upstreamDir, 'unwanted', 'nested', 'code.ts'), 'export const x = 1;\n', 'utf8');
		writeFileSync(join(upstreamDir, 'DROPME.md'), 'drop me\n', 'utf8');
		const newSha = fixtureCommit(upstreamDir, 'fixture: add unwanted subtree and file', '2026-04-02T00:00:00Z');
		fixtureGit(upstreamDir, ['tag', '-f', 't1', newSha]);
		const upstream = { ...baseUpstream, t1: { ...baseUpstream.t1, sha: newSha } };

		const patchesDir = makeTempRoot('removed-prune-patches');
		makePatchSet(patchesDir, upstream);
		const pinText = `${upstream.t1.tag}@${upstream.t1.sha}`;

		// Add an .mjs guard test under delta/own/ (already covered by the fixture's own root unit).
		mkdirSync(join(patchesDir, 'delta', 'own', 'test'), { recursive: true });
		writeFileSync(
			join(patchesDir, 'delta', 'own', 'test', 'prune.guard.test.mjs'),
			`import { describe, it } from 'node:test';\ndescribe('patchset.guard.prune-subtree', () => {\n\tit('patchset.guard.prune-file', () => {});\n});\n`,
			'utf8'
		);

		expect(ownTestIds(patchesDir).has('patchset.guard.prune-subtree')).toBe(true);
		expect(ownTestIds(patchesDir).has('patchset.guard.prune-file')).toBe(true);

		const existingRemoved = parseRemoved(JSON.parse(readFileSync(join(patchesDir, REMOVED_PATH), 'utf8'))).entries;
		const removedDoc = {
			schemaVersion: 2 as const,
			entries: [
				...existingRemoved,
				{
					id: 'CK-shell-906',
					kind: 'directory' as const,
					target: 'unwanted',
					how: 'pruned declaratively from generated tree via delta/removed.json',
					owner: 'shell-core',
					reason: 'strip unwanted subtree',
					link: 'none',
					pin: pinText,
					contractTests: ['patchset.guard.prune-subtree'],
					materialize: true
				},
				{
					id: 'CK-shell-907',
					kind: 'file' as const,
					target: 'DROPME.md',
					how: 'pruned declaratively from generated tree via delta/removed.json',
					owner: 'shell-core',
					reason: 'strip unwanted root file',
					link: 'none',
					pin: pinText,
					contractTests: ['patchset.guard.prune-file'],
					materialize: true
				}
			]
		};
		writeFileSync(join(patchesDir, REMOVED_PATH), serializeRemoved(removedDoc), 'utf8');

		const config = loadConfig(patchesDir);
		expect(config).not.toBeNull();
		if (config === null) return;
		const resolution = { path: upstreamDir, source: 'flag' as const, exists: true, warning: null };
		const syncOut = makeSilentOutput('load');
		const synced = runSync({
			patchesDir,
			resolution,
			config,
			type: stubProjectType,
			out: syncOut.out,
			fresh: true,
			dryRun: false,
			verbose: false
		});
		expect(synced.exitCode, `${JSON.stringify(synced)} :: ${syncOut.logs.join('')}`).toBe(0);
		expect(existsSync(join(upstreamDir, 'unwanted'))).toBe(false);
		expect(existsSync(join(upstreamDir, 'DROPME.md'))).toBe(false);

		const verified = runVerify({ patchesDir, resolution, config, type: stubProjectType });
		expect(verified.findings).toEqual([]);

		// Running save over a clean tree with materialized removals must succeed without DELETES-UPSTREAM-FILE or INTERNAL errors.
		const saveOut = makeSilentOutput('save');
		const saved = runSave({
			patchesDir,
			resolution,
			config,
			type: stubProjectType,
			out: saveOut.out,
			paths: [],
			commit: false,
			message: null,
			verbose: false,
			allowNewFile: []
		});
		expect(saved.exitCode, saveOut.logs.join('')).toBe(0);
		expect(existsSync(join(upstreamDir, 'unwanted'))).toBe(false);

		// Overlapping an own target inside a materialized removed directory is refused.
		writeFileSync(
			join(patchesDir, REMOVED_PATH),
			serializeRemoved({
				schemaVersion: 2,
				entries: [
					...removedDoc.entries,
					{
						id: 'CK-shell-908',
						kind: 'directory',
						target: 'src/patchset',
						how: 'overlaps own root',
						owner: 'shell-core',
						reason: 'test overlap refusal',
						link: 'none',
						pin: pinText,
						contractTests: ['patchset.guard.prune-subtree'],
						materialize: true
					}
				]
			}),
			'utf8'
		);
		const overlapOut = makeSilentOutput('load');
		const overlapResult = runSync({
			patchesDir,
			resolution,
			config,
			type: stubProjectType,
			out: overlapOut.out,
			fresh: true,
			dryRun: false,
			verbose: false
		});
		expect(overlapResult.exitCode).not.toBe(0);
	});
});
