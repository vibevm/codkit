// unit: generic upstream-base materializer (per-file fast-import commits, zero
// Change-Id:, whitespace-tolerant apply, add/delete/mode/binary patches,
// duplicate & multi-file refusal, child gitlink base commit, O(1) stamp reuse,
// read-only readUpstreamBaseBlob, and verifyUpstreamBaseTree).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ProjectType, UpstreamBasePlan } from '@codkit/type-api';
import {
	ensureUpstreamBase,
	readGitBlobBytes,
	readUpstreamBaseBlob,
	readUpstreamBaseContext,
	readUpstreamBaseStamp,
	UPSTREAM_BASE_BRANCH_PREFIX,
	verifyUpstreamBaseTree
} from '../../src/lib/upstreamBase.ts';

const temps: string[] = [];
afterAll(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: 'Upstream Author',
	GIT_AUTHOR_EMAIL: 'upstream@example.invalid',
	GIT_COMMITTER_NAME: 'Upstream Author',
	GIT_COMMITTER_EMAIL: 'upstream@example.invalid',
	GIT_AUTHOR_DATE: '2026-12-15T12:00:00Z',
	GIT_COMMITTER_DATE: '2026-12-15T12:00:00Z'
};

function git(cwd: string, args: string[]): string {
	const res = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });
	expect(res.status, `git ${args.join(' ')} in ${cwd}: ${res.stderr}`).toBe(0);
	return res.stdout.trim();
}

function makePlanType(plan: UpstreamBasePlan): ProjectType {
	return {
		id: 'synthetic-layered',
		upstreamBase: {
			plan: () => plan
		}
	} as unknown as ProjectType;
}

describe('upstreamBase materializer and read-only inspector', () => {
	it('builds deterministic per-file base commits (add, modify, delete, mode, rewrite, child gitlink) with zero Change-Id and reuses stamp in O(1)', () => {
		const root = mkdtempSync(join(tmpdir(), 'codkit-upstream-base-unit-'));
		temps.push(root);
		const src = join(root, 'src');
		const v8 = join(src, 'v8');
		mkdirSync(v8, { recursive: true });

		git(v8, ['init', '-b', 'main']);
		writeFileSync(join(v8, 'foo.cc'), 'int v8_val = 1;\n');
		git(v8, ['add', 'foo.cc']);
		git(v8, ['commit', '-m', 'init v8']);
		const v8Pin = git(v8, ['rev-parse', 'HEAD']);

		git(src, ['init', '-b', 'main']);
		mkdirSync(join(src, 'chrome'), { recursive: true });
		writeFileSync(join(src, 'chrome', 'VERSION'), 'MAJOR=160\nMINOR=0\nBUILD=8195\nPATCH=60\n');
		writeFileSync(join(src, 'chrome', 'mod.cc'), 'int  x = 1;\nint y = 2;\n');
		writeFileSync(join(src, 'chrome', 'drop.cc'), 'int drop_me = 1;\n');
		git(src, ['add', 'chrome/VERSION', 'chrome/mod.cc', 'chrome/drop.cc']);
		git(src, ['update-index', '--add', '--cacheinfo', `160000,${v8Pin},v8`]);
		git(src, ['commit', '-m', 'init src']);
		const srcPin = git(src, ['rev-parse', 'HEAD']);

		// Whitespace-tolerant patch (single space vs double space in mod.cc!)
		const modPatch = Buffer.from(
			[
				'diff --git a/chrome/mod.cc b/chrome/mod.cc',
				'--- a/chrome/mod.cc',
				'+++ b/chrome/mod.cc',
				'@@ -1,2 +1,3 @@',
				' int x = 1;',
				'+int layer_added = 42;',
				' int y = 2;',
				''
			].join('\n'),
			'utf8'
		);
		const addExecPatch = Buffer.from(
			[
				'diff --git a/chrome/tool.sh b/chrome/tool.sh',
				'new file mode 100755',
				'--- /dev/null',
				'+++ b/chrome/tool.sh',
				'@@ -0,0 +1,2 @@',
				'+#!/bin/sh',
				'+echo ok',
				''
			].join('\n'),
			'utf8'
		);
		const delPatch = Buffer.from(
			[
				'diff --git a/chrome/drop.cc b/chrome/drop.cc',
				'deleted file mode 100644',
				'--- a/chrome/drop.cc',
				'+++ /dev/null',
				'@@ -1 +0,0 @@',
				'-int drop_me = 1;',
				''
			].join('\n'),
			'utf8'
		);
		const v8Patch = Buffer.from(
			['diff --git a/foo.cc b/foo.cc', '--- a/foo.cc', '+++ b/foo.cc', '@@ -1 +1,2 @@', ' int v8_val = 1;', '+int v8_layer = 9;', ''].join(
				'\n'
			),
			'utf8'
		);
		const versionBytes = Buffer.from('MAJOR=160\nMINOR=1\nBUILD=104\nPATCH=19\n', 'utf8');
		const digest = createHash('sha256').update('plan-v1').digest('hex');

		const plan: UpstreamBasePlan = {
			baseKey: '160.0.8195.60-1.104.19',
			layerName: 'layer',
			authorName: 'layer-base',
			authorEmail: 'layer-base@codkit.invalid',
			layerPin: `v1.104.19@${'a'.repeat(40)}`,
			planDigest: digest,
			externalRepos: [{ repo: '//ext', pinSha: 'b'.repeat(40) }],
			repos: [
				{
					repo: '//',
					patches: [
						{ id: 'layer/mod.patch', targetPath: 'chrome/mod.cc', patchBytes: modPatch },
						{ id: 'layer/tool.patch', targetPath: 'chrome/tool.sh', patchBytes: addExecPatch },
						{ id: 'layer/drop.patch', targetPath: 'chrome/drop.cc', patchBytes: delPatch }
					],
					fileRewrites: [{ id: 'layer/version', targetPath: 'chrome/VERSION', bytes: versionBytes }]
				},
				{
					repo: '//v8',
					patches: [{ id: 'layer/v8-foo.patch', targetPath: 'foo.cc', patchBytes: v8Patch }]
				}
			],
			warnings: ['unlisted patch directory: patches/third_party/dead (1 patch)']
		};
		const fakeType = makePlanType(plan);

		// 1. Before ensure: readUpstreamBaseContext is read-only and reports fresh=false; readUpstreamBaseBlob works read-only!
		const before = readUpstreamBaseContext(src, srcPin, fakeType);
		expect(before.active).toBe(true);
		expect(before.fresh).toBe(false);
		expect(before.touchedChildRepos).toEqual(['//v8']);
		expect(readUpstreamBaseStamp(src)).toBeNull();
		const roMod = readUpstreamBaseBlob({
			treeDir: src,
			rawPinSha: srcPin,
			type: fakeType,
			repo: '//',
			innerPath: 'chrome/mod.cc',
			state: before
		});
		expect(Buffer.from(roMod ?? []).toString('utf8')).toContain('int layer_added = 42;');
		const roVer = readUpstreamBaseBlob({
			treeDir: src,
			rawPinSha: srcPin,
			type: fakeType,
			repo: '//',
			innerPath: 'chrome/VERSION',
			state: before
		});
		expect(Buffer.from(roVer ?? []).toString('utf8')).toBe('MAJOR=160\nMINOR=1\nBUILD=104\nPATCH=19\n');
		const roDrop = readUpstreamBaseBlob({
			treeDir: src,
			rawPinSha: srcPin,
			type: fakeType,
			repo: '//',
			innerPath: 'chrome/drop.cc',
			state: before
		});
		expect(roDrop).toBeNull();
		// Confirm zero refs or stamps were created by read-only reads!
		expect(readUpstreamBaseStamp(src)).toBeNull();

		// 2. Materialize upstream-base branch (does not touch working tree!)
		const built = ensureUpstreamBase({ treeDir: src, rawPinSha: srcPin, type: fakeType });
		expect(built.rebuilt).toBe(true);
		expect(built.fresh).toBe(true);
		expect(built.rootTip).toMatch(/^[0-9a-f]{40}$/);
		expect(built.childTips.get('//v8')).toMatch(/^[0-9a-f]{40}$/);
		expect(git(src, ['status', '--porcelain'])).toBe('');
		expect(git(v8, ['status', '--porcelain'])).toBe('');

		const ref = `refs/heads/${UPSTREAM_BASE_BRANCH_PREFIX}${plan.baseKey}`;
		// Verify per-file commits, trailers, and ZERO Change-Id!
		const log = git(src, ['log', '--format=%s%n%b---', `${srcPin}..${ref}`]);
		expect(log).toContain('layer: chrome/mod.cc');
		expect(log).toContain('Codkit-Upstream-Layer: layer/mod.patch');
		expect(log).toContain('layer: chrome/tool.sh');
		expect(log).toContain('layer: chrome/drop.cc');
		expect(log).toContain('layer: chrome/VERSION');
		expect(log).toContain('layer: update subrepo gitlinks');
		expect(log).not.toContain('Change-Id:');

		// Verify file modes, deletion, rewrite, and child gitlink in resulting tree.
		expect(git(src, ['ls-tree', ref, 'chrome/tool.sh'])).toMatch(/^100755 blob /);
		expect(git(src, ['ls-tree', ref, 'chrome/drop.cc'])).toBe('');
		expect(git(src, ['ls-tree', ref, 'v8'])).toBe(`160000 commit ${built.childTips.get('//v8')}\tv8`);
		expect(Buffer.from(readGitBlobBytes(src, ref, 'chrome/VERSION') ?? []).toString('utf8')).toBe(
			'MAJOR=160\nMINOR=1\nBUILD=104\nPATCH=19\n'
		);
		expect(Buffer.from(readGitBlobBytes(v8, ref, 'foo.cc') ?? []).toString('utf8')).toContain('int v8_layer = 9;');

		// Verify tree-equality cross-check helper.
		const expectedTree = git(src, ['rev-parse', `${ref}^{tree}`]);
		expect(verifyUpstreamBaseTree(src, ref, expectedTree)).toBe(true);
		expect(verifyUpstreamBaseTree(src, ref, '0'.repeat(40))).toBe(false);

		// 3. Second call hits O(1) stamp cache (rebuilt=false, identical SHA!).
		const cached = ensureUpstreamBase({ treeDir: src, rawPinSha: srcPin, type: fakeType });
		expect(cached.rebuilt).toBe(false);
		expect(cached.rootTip).toBe(built.rootTip);

		// 4. Deleting the ref invalidates cache and triggers rebuild with identical deterministic SHA!
		git(src, ['branch', '-D', `${UPSTREAM_BASE_BRANCH_PREFIX}${plan.baseKey}`]);
		expect(readUpstreamBaseContext(src, srcPin, fakeType).fresh).toBe(false);
		const rebuilt = ensureUpstreamBase({ treeDir: src, rawPinSha: srcPin, type: fakeType });
		expect(rebuilt.rebuilt).toBe(true);
		expect(rebuilt.rootTip).toBe(built.rootTip);
		expect(existsSync(join(src, '.git', 'codkit', 'upstream-base.json'))).toBe(true);
	});

	it('refuses duplicate target paths and multi-file patches', () => {
		const root = mkdtempSync(join(tmpdir(), 'codkit-upstream-base-bad-'));
		temps.push(root);
		const src = join(root, 'src');
		mkdirSync(src, { recursive: true });
		git(src, ['init', '-b', 'main']);
		writeFileSync(join(src, 'a.cc'), 'int a = 1;\n');
		git(src, ['add', 'a.cc']);
		git(src, ['commit', '-m', 'init']);
		const pin = git(src, ['rev-parse', 'HEAD']);

		const onePatch = Buffer.from('diff --git a/a.cc b/a.cc\n--- a/a.cc\n+++ b/a.cc\n@@ -1 +1,2 @@\n int a = 1;\n+int b = 2;\n');
		const dupType = makePlanType({
			baseKey: 'dup-test',
			layerName: 'layer',
			authorName: 'layer',
			authorEmail: 'layer@example.invalid',
			layerPin: 'v1',
			planDigest: 'd1',
			externalRepos: [],
			repos: [
				{
					repo: '//',
					patches: [
						{ id: 'p1', targetPath: 'a.cc', patchBytes: onePatch },
						{ id: 'p2', targetPath: 'a.cc', patchBytes: onePatch }
					]
				}
			],
			warnings: []
		});
		expect(() => ensureUpstreamBase({ treeDir: src, rawPinSha: pin, type: dupType })).toThrow(/duplicate upstream-base patch target/i);

		const multiFilePatch = Buffer.from(
			'diff --git a/a.cc b/a.cc\n--- a/a.cc\n+++ b/a.cc\n@@ -1 +1 @@\n-int a = 1;\n+int a = 2;\ndiff --git a/b.cc b/b.cc\n--- a/b.cc\n+++ b/b.cc\n@@ -1 +1 @@\n-x\n+y\n'
		);
		const multiType = makePlanType({
			baseKey: 'multi-test',
			layerName: 'layer',
			authorName: 'layer',
			authorEmail: 'layer@example.invalid',
			layerPin: 'v1',
			planDigest: 'd2',
			externalRepos: [],
			repos: [{ repo: '//', patches: [{ id: 'p-multi', targetPath: 'a.cc', patchBytes: multiFilePatch }] }],
			warnings: []
		});
		expect(() => ensureUpstreamBase({ treeDir: src, rawPinSha: pin, type: multiType })).toThrow(/only single-file patches are supported/i);
	});
});
