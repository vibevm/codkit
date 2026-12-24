// unit: codkit explain, maxTouchedUpstreamFiles budget (status + verify),
// LayersArea.verifyOwn, and pluggable BuildArea.extractGuardTestIds.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { statusCommand } from '../../src/commands/status.ts';
import { explainCommand } from '../../src/commands/explain.ts';
import { loadConfig } from '../../src/lib/configFile.ts';
import { explainUpstreamPath } from '../../src/lib/explainEngine.ts';
import { ownTestIds } from '../../src/lib/inventory.ts';
import { Output } from '../../src/lib/jsonOut.ts';
import { runSync } from '../../src/lib/syncEngine.ts';
import { touchedUpstreamFilesOf } from '../../src/lib/touchedUpstream.ts';
import { runVerify } from '../../src/lib/verifyEngine.ts';
import { fixtureGit, makeUpstream } from '../fixtures/makeUpstream.ts';
import { makePatchSet } from '../fixtures/makePatchSet.ts';
import { projectType as stubProjectType, stubType } from '../fixtures/stubType.ts';
import { cleanupTempRoots, makeTempRoot } from '../support/tmp.ts';

afterAll(cleanupTempRoots);

function makeOutput(): { readonly out: Output; readonly lines: string[]; json(exitCode?: number): Record<string, unknown> } {
	const lines: string[] = [];
	const out = new Output({
		command: 'test',
		version: '0.0.0',
		jsonMode: true,
		streams: { writeOut: (chunk: string) => lines.push(chunk), writeErr: () => {} }
	});
	return {
		out,
		lines,
		json: (exitCode = 0) => {
			out.finish(exitCode);
			return JSON.parse(lines.join('')) as Record<string, unknown>;
		}
	};
}

function makeLocations(patchesDir: string, forkDir: string) {
	return {
		tool: { path: patchesDir, source: 'install' as const, exists: true, warning: null },
		patchesDir: { path: patchesDir, source: 'flag' as const, exists: true, warning: null },
		forkDir: { path: forkDir, source: 'flag' as const, exists: true, warning: null }
	};
}

const TEST_FLAGS = {
	forkDir: null,
	patchesDir: null,
	json: true,
	verbose: false,
	ci: true,
	offline: true
};

describe('codkit explain', () => {
	it('reports layers in application order, family shadow overrides, and offline git blame line ranges', async () => {
		const upstream = makeUpstream(makeTempRoot('explain-upstream'));
		fixtureGit(upstream.dir, ['checkout', '--quiet', upstream.t1.sha]);
		const patchesDir = makeTempRoot('explain-patchset');
		makePatchSet(patchesDir, upstream);
		const config = loadConfig(patchesDir)!;

		const type = stubType({
			layers: {
				...stubProjectType.layers,
				explainPath: ({ path }) =>
					path === 'source/app/browser/parts/example/examplePart.ts'
						? [{ layer: 'shadow-override', artifact: 'delta/own/chromium_src/examplePart.ts', detail: 'shadow override' }]
						: []
			}
		});

		const loaded = runSync({
			patchesDir,
			resolution: { path: upstream.dir, source: 'flag', exists: true, warning: null },
			config,
			type,
			fresh: false,
			dryRun: false,
			verbose: false,
			out: makeOutput().out
		});
		expect(loaded.exitCode).toBe(0);

		const target = 'source/app/browser/parts/example/examplePart.ts';
		const explained = explainUpstreamPath({
			patchesDir,
			treeDir: upstream.dir,
			config,
			type,
			targetPath: target
		});
		expect(explained.path).toBe(target);
		expect(explained.layers.map((layer) => layer.layer)).toEqual(['patch', 'rewrite-rule', 'shadow-override']);
		expect(explained.blameAvailable).toBe(true);
		expect(explained.blameRanges.length).toBeGreaterThanOrEqual(2);
		expect(explained.blameRanges.some((range) => range.layer === 'upstream')).toBe(true);
		expect(explained.blameRanges.some((range) => range.layer !== 'upstream')).toBe(true);

		// --no-blame skips git blame cleanly
		const noBlame = explainUpstreamPath({
			patchesDir,
			treeDir: upstream.dir,
			config,
			type,
			targetPath: target,
			noBlame: true
		});
		expect(noBlame.blameAvailable).toBe(false);
		expect(noBlame.blameRanges).toEqual([]);

		// Command JSON output check
		const captured = makeOutput();
		const exitCode = await explainCommand.run({
			toolRoot: patchesDir,
			locations: makeLocations(patchesDir, upstream.dir),
			patchesDir,
			args: [target],
			flags: TEST_FLAGS,
			commandFlags: new Map(),
			env: {},
			config,
			type,
			out: captured.out
		});
		expect(exitCode).toBe(0);
		const payload = captured.json(exitCode);
		expect((payload['data'] as Record<string, unknown>)['blameAvailable']).toBe(true);
	});
});

describe('touched upstream file budget, verifyOwn, and pluggable extractGuardTestIds', () => {
	it('reports touched upstream files in status and refuses in verify with CK-E-PATCH-BUDGET when exceeded', async () => {
		const upstream = makeUpstream(makeTempRoot('budget-upstream'));
		fixtureGit(upstream.dir, ['checkout', '--quiet', upstream.t1.sha]);
		const patchesDir = makeTempRoot('budget-patchset');
		makePatchSet(patchesDir, upstream);
		const config = loadConfig(patchesDir)!;

		const strictType = stubType({
			layout: {
				...stubProjectType.layout,
				maxTouchedUpstreamFiles: 1,
				maxTouchedSourceFiles: 1
			},
			layers: {
				...stubProjectType.layers,
				verifyOwn: ({ ownFiles, upstreamExists }) => {
					expect(ownFiles.length).toBeGreaterThan(0);
					expect(upstreamExists('manifest.json')).toBe(true);
					expect(upstreamExists('nonexistent/file.cc')).toBe(false);
					return [
						{
							path: 'delta/own/shadow/orphan.cc',
							detail: 'shadow override has no upstream target',
							hint: 'remove the orphan shadow override'
						}
					];
				}
			}
		});

		const touched = touchedUpstreamFilesOf(patchesDir, strictType);
		expect(touched.length).toBeGreaterThan(1);

		const loaded = runSync({
			patchesDir,
			resolution: { path: upstream.dir, source: 'flag', exists: true, warning: null },
			config,
			type: strictType,
			fresh: false,
			dryRun: false,
			verbose: false,
			out: makeOutput().out
		});
		expect(loaded.exitCode).toBe(0);

		const verified = runVerify({
			patchesDir,
			resolution: { path: upstream.dir, source: 'flag', exists: true, warning: null },
			config,
			type: strictType
		});
		expect(verified.findings.some((item) => item.code === 'PATCH-BUDGET')).toBe(true);
		expect(verified.findings.some((item) => item.code === 'ARTIFACT-BROKEN' && item.message.includes('no upstream target'))).toBe(true);

		const statusOut = makeOutput();
		const statusCode = await statusCommand.run({
			toolRoot: patchesDir,
			locations: makeLocations(patchesDir, upstream.dir),
			patchesDir,
			args: [],
			flags: TEST_FLAGS,
			commandFlags: new Map(),
			env: {},
			config,
			type: strictType,
			out: statusOut.out
		});
		const data = statusOut.json(statusCode)['data'] as Record<string, unknown>;
		expect(data['touchedUpstreamFiles']).toBe(touched.length);
		expect(data['maxTouchedUpstreamFiles']).toBe(1);
		expect(data['maxTouchedSourceFiles']).toBe(1);
		expect(typeof data['touchedUpstreamSourceFiles']).toBe('number');
		expect(data['touchedUpstreamSourceFiles'] as number).toBeLessThanOrEqual(touched.length);
	});

	it('delegates guard-test ID extraction to type.build.extractGuardTestIds with lazy binary-safe reading', () => {
		const upstream = makeUpstream(makeTempRoot('guard-ext-upstream'));
		const patchesDir = makeTempRoot('guard-ext-patchset');
		makePatchSet(patchesDir, upstream);

		const ownDir = join(patchesDir, 'delta', 'own');
		mkdirSync(join(ownDir, 'tests'), { recursive: true });
		writeFileSync(join(ownDir, 'tests', 'sample_unittest.cc'), 'TEST_F(VibeSuite, CK_chrome_001) {}\n', 'utf8');
		writeFileSync(join(ownDir, 'tests', 'asset.bin'), Buffer.from([0, 1, 2, 255]));

		const readCalls: string[] = [];
		const customType = stubType({
			build: {
				...stubProjectType.build,
				extractGuardTestIds: (paths, read) => {
					const found: string[] = [];
					for (const rel of paths) {
						if (!rel.endsWith('_unittest.cc')) continue;
						readCalls.push(rel);
						const text = read(rel);
						if (text?.includes('CK_chrome_001')) found.push('CK-chrome-001');
					}
					return found;
				}
			}
		});

		const ids = ownTestIds(patchesDir, customType);
		expect(ids.has('CK-chrome-001')).toBe(true);
		expect(readCalls).toEqual(['tests/sample_unittest.cc']);
		expect(readCalls).not.toContain('tests/asset.bin');
	});
});
