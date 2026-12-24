// unit: multi-repo prefix routing, nested gitlink & DEPS pin resolution,
// pure-FS gitdir/HEAD reading, optional `# repo:` .ckpatch header round-trip,
// and gitHistory 160000 gitlink commit writing.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { encodeUtf8 } from '../../src/lib/bytes.ts';
import { writeHistory } from '../../src/lib/gitHistory.ts';
import { formatPatchHeader, parseCkpatch, serializeCkpatch } from '../../src/lib/patchFormat.ts';
import { rebaseHeaderMetadataSha256 } from '../../src/lib/rebaseOntoPinPending.ts';
import {
	deepestFirstRepos,
	discoverEnclosingChildRepo,
	isValidChildRepoPrefix,
	normalizePatchedRepos,
	routeTargetPath
} from '../../src/lib/subrepoMap.ts';
import {
	assertNoSavedByGclientBranches,
	listGitlinkChildren,
	parseDepsPin,
	readGitHeadSha,
	resolveChildPinSha,
	resolveGitDir
} from '../../src/lib/subrepoPin.ts';

const temps: string[] = [];
afterAll(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const CONVENTIONS = {
	idPattern: '^CK-[a-z][a-z0-9-]*-[0-9]{3,4}$',
	interventionTypes: ['extend', 'modify', 'brand'],
	categories: ['core', 'build']
};

const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: 'Test',
	GIT_AUTHOR_EMAIL: 't@example.invalid',
	GIT_COMMITTER_NAME: 'Test',
	GIT_COMMITTER_EMAIL: 't@example.invalid',
	GIT_AUTHOR_DATE: '2026-12-15T12:00:00Z',
	GIT_COMMITTER_DATE: '2026-12-15T12:00:00Z'
};

function gitIn(cwd: string, args: string[]): string {
	const r = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });
	expect(r.status, `${args.join(' ')}: ${r.stderr}`).toBe(0);
	return r.stdout.trim();
}

describe('subrepoMap', () => {
	it('validates GN child prefixes and routes longest-prefix match', () => {
		expect(isValidChildRepoPrefix('//v8')).toBe(true);
		expect(isValidChildRepoPrefix('//third_party/devtools-frontend/src')).toBe(true);
		expect(isValidChildRepoPrefix('//')).toBe(false);
		expect(isValidChildRepoPrefix('//v8/')).toBe(false);
		expect(isValidChildRepoPrefix('//../escape')).toBe(false);
		expect(normalizePatchedRepos(['//v8', '//third_party/skia', '//v8'])).toEqual(['//', '//third_party/skia', '//v8']);

		const repos = ['//', '//third_party/outer', '//third_party/outer/inner', '//v8'];
		expect(deepestFirstRepos(repos)).toEqual(['//third_party/outer/inner', '//third_party/outer', '//v8', '//']);
		const deep = routeTargetPath('/tree', 'third_party/outer/inner/a.cc', repos);
		expect(deep.repo).toBe('//third_party/outer/inner');
		expect(deep.innerPath).toBe('a.cc');
		expect(deep.isChild).toBe(true);
		const root = routeTargetPath('/tree', 'chrome/common/a.cc', repos);
		expect(root.repo).toBe('//');
		expect(root.innerPath).toBe('chrome/common/a.cc');
		expect(root.isChild).toBe(false);
	});
});

describe('patchFormat optional # repo: header', () => {
	const pin = `160.0.8195.60@${'a'.repeat(40)}`;

	it('round-trips byte-identically with and without # repo: and enforces target prefix', () => {
		const header = formatPatchHeader({
			id: 'CK-v8-001',
			repo: '//v8',
			type: 'extend',
			category: 'core',
			owner: 'browser-core',
			reason: 'hook v8',
			link: 'none',
			cause: 'none',
			pin,
			contractTests: []
		});
		expect(header).toContain('# repo: //v8\n');
		const raw = encodeUtf8(`${header}--- a/v8/foo.cc\n+++ b/v8/foo.cc\n@@ -1 +1,2 @@\n int a = 1;\n+int b = 2;\n`);
		const parsed = parseCkpatch(raw, CONVENTIONS, 'delta/patches/v8__foo.cc.ckpatch');
		expect(parsed.header.repo).toBe('//v8');
		expect(parsed.header.repoExplicit).toBe(true);
		expect(parsed.targetPath).toBe('v8/foo.cc');
		expect(Buffer.from(serializeCkpatch(parsed)).toString('utf8')).toBe(Buffer.from(raw).toString('utf8'));

		// Root patch omits # repo: and preserves existing rebase metadata hash.
		const rootHeader = formatPatchHeader({
			id: 'CK-chrome-001',
			repo: '//',
			type: 'extend',
			category: 'core',
			owner: 'browser-core',
			reason: 'hook chrome',
			link: 'none',
			cause: 'none',
			pin,
			contractTests: []
		});
		expect(rootHeader).not.toContain('# repo:');
		const rootRaw = encodeUtf8(`${rootHeader}--- a/chrome/a.cc\n+++ b/chrome/a.cc\n@@ -1 +1,2 @@\n int a = 1;\n+int b = 2;\n`);
		const rootParsed = parseCkpatch(rootRaw, CONVENTIONS, 'delta/patches/chrome__a.cc.ckpatch');
		expect(rootParsed.header.repo).toBe('//');
		expect(rootParsed.header.repoExplicit).toBe(false);
		expect(rebaseHeaderMetadataSha256(rootParsed.header)).not.toBe(rebaseHeaderMetadataSha256(parsed.header));

		// Mismatched target prefix is refused.
		const mismatch = encodeUtf8(`${header}--- a/chrome/foo.cc\n+++ b/chrome/foo.cc\n@@ -1 +1,2 @@\n int a = 1;\n+int b = 2;\n`);
		expect(() => parseCkpatch(mismatch, CONVENTIONS, 'delta/patches/chrome__foo.cc.ckpatch')).toThrow(
			/does not sit inside declared header repo/
		);

		// Redundant `# repo: //` is refused.
		const redundantRoot = encodeUtf8(header.replace('# repo: //v8', '# repo: //') + '--- a/a.cc\n+++ b/a.cc\n@@ -1 +1,2 @@\n a\n+b\n');
		expect(() => parseCkpatch(redundantRoot, CONVENTIONS, 'delta/patches/a.cc.ckpatch')).toThrow(/not a valid child repository prefix/);
	});
});

describe('subrepoPin & gitHistory 160000 gitlinks', () => {
	it('resolves nested 2-level gitlinks, linked .git files, DEPS Var() fallback, and writes 160000 commits', () => {
		const root = mkdtempSync(join(tmpdir(), 'codkit-subrepo-pin-'));
		temps.push(root);
		const src = join(root, 'src');
		const outer = join(src, 'third_party', 'outer');
		const inner = join(outer, 'inner');
		const linkedGitStorage = join(root, 'linked-inner-git');
		mkdirSync(inner, { recursive: true });

		gitIn(inner, ['init', '-b', 'main', '--separate-git-dir', linkedGitStorage]);
		writeFileSync(join(inner, 'leaf.cc'), 'int leaf = 1;\n');
		gitIn(inner, ['add', 'leaf.cc']);
		gitIn(inner, ['commit', '-m', 'init inner']);
		const innerSha = gitIn(inner, ['rev-parse', 'HEAD']);

		// Linked `.git` pointer file resolution + HEAD reading in pure Node FS.
		expect(resolveGitDir(inner)).toBe(linkedGitStorage);
		expect(readGitHeadSha(inner)).toBe(innerSha);

		gitIn(outer, ['init', '-b', 'main']);
		writeFileSync(join(outer, 'mid.cc'), 'int mid = 1;\n');
		gitIn(outer, ['add', 'mid.cc']);
		gitIn(outer, ['update-index', '--add', '--cacheinfo', `160000,${innerSha},inner`]);
		gitIn(outer, ['commit', '-m', 'init outer']);
		const outerSha = gitIn(outer, ['rev-parse', 'HEAD']);

		const depsOnlySha = 'b'.repeat(40);
		gitIn(src, ['init', '-b', 'main']);
		writeFileSync(
			join(src, 'DEPS'),
			[
				'vars = {',
				`  'skia_rev': '${depsOnlySha}',`,
				'}',
				'deps = {',
				"  'src/third_party/skia': 'https://example.invalid/skia.git' + '@' + Var('skia_rev'),",
				'}',
				''
			].join('\n')
		);
		gitIn(src, ['add', 'DEPS']);
		gitIn(src, ['update-index', '--add', '--cacheinfo', `160000,${outerSha},third_party/outer`]);
		gitIn(src, ['commit', '-m', 'init src']);
		const srcSha = gitIn(src, ['rev-parse', 'HEAD']);

		expect(listGitlinkChildren(src, srcSha).get('third_party/outer')).toBe(outerSha);
		expect(resolveChildPinSha(src, srcSha, 'third_party/outer')).toBe(outerSha);
		expect(resolveChildPinSha(src, srcSha, 'third_party/outer/inner')).toBe(innerSha);
		expect(resolveChildPinSha(src, srcSha, 'third_party/skia')).toBe(depsOnlySha);
		expect(parseDepsPin("deps = { 'src/v8': { 'url': 'https://x/v8.git@" + 'c'.repeat(40) + "' } }\n", 'v8')).toBe('c'.repeat(40));

		// O(1) enclosing discovery finds the deepest child repo.
		const found = discoverEnclosingChildRepo(src, 'third_party/outer/inner/leaf.cc');
		expect(found?.repo).toBe('//third_party/outer/inner');
		expect(found?.innerPath).toBe('leaf.cc');

		// writeHistory updates 160000 gitlink commit cleanly.
		writeFileSync(join(outer, 'mid.cc'), 'int mid = 2;\n');
		gitIn(outer, ['add', 'mid.cc']);
		gitIn(outer, ['commit', '-m', 'bump outer']);
		const outerSha2 = gitIn(outer, ['rev-parse', 'HEAD']);
		const [gitlinkCommit] = writeHistory({
			treeDir: src,
			parent: srcSha,
			dateIso: '2026-12-15T12:00:00Z',
			authorName: 'Codkit',
			authorEmail: 'codkit@local',
			commits: [{ message: 'codkit: update subrepo gitlinks', changes: [{ path: 'third_party/outer', mode: '160000', oid: outerSha2 }] }]
		});
		expect(gitlinkCommit).toMatch(/^[0-9a-f]{40}$/);
		expect(listGitlinkChildren(src, gitlinkCommit!).get('third_party/outer')).toBe(outerSha2);

		// saved-by-gclient-* guard refuses loudly.
		expect(() => assertNoSavedByGclientBranches(src, ['third_party/outer'])).not.toThrow();
		gitIn(outer, ['branch', 'saved-by-gclient-12345678']);
		expect(() => assertNoSavedByGclientBranches(src, ['third_party/outer'])).toThrow(/saved-by-gclient-12345678/);
	});
});
