// unit: Chromium-family engine hardening invariants (nested .git protection,
// safe :(exclude) pruning, LASTCHANGE no-Change-Id, ignored gitlinks and
// ignored tracked regular files, and deterministic generated-branch SHAs).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/lib/configFile.ts';
import { loadConventions } from '../../src/lib/conventionsFile.ts';
import { runGit } from '../../src/lib/gitx.ts';
import { Output } from '../../src/lib/jsonOut.ts';
import { ownedRootsOf } from '../../src/lib/ownedRoots.ts';
import { writePendingHeader } from '../../src/lib/pendingHeader.ts';
import { runSave } from '../../src/lib/saveEngine.ts';
import { cleanUntracked, runSync } from '../../src/lib/syncEngine.ts';
import { fixtureCommit, fixtureGit, makeUpstream } from '../fixtures/makeUpstream.ts';
import { makePatchSet } from '../fixtures/makePatchSet.ts';
import { projectType as stubProjectType, stubType } from '../fixtures/stubType.ts';
import { cleanupTempRoots, makeTempRoot } from '../support/tmp.ts';

afterAll(cleanupTempRoots);

function makeOutput(): Output {
	return new Output({
		command: 'test',
		version: '0.0.0',
		jsonMode: true,
		streams: { writeOut: () => {}, writeErr: () => {} }
	});
}

describe('cleanUntracked nested-git protection and safe :(exclude) pruning', () => {
	it('protects nested .git directories and .git worktree pointer files when protectNestedGitRepos is true', () => {
		const upstream = makeUpstream(makeTempRoot('nested-git-upstream'));
		const patchesDir = makeTempRoot('nested-git-patchset');
		makePatchSet(patchesDir, upstream);
		const config = loadConfig(patchesDir)!;
		const type = stubType({
			layout: {
				...stubProjectType.layout,
				cleanupWhitelist: ['/out/', '/out*/'],
				protectNestedGitRepos: true
			}
		});
		const conventions = loadConventions(type, patchesDir);
		const roots = ownedRootsOf(type, config.typeConfig);

		// 1. Nested repo with .git directory (like a DEPS checkout)
		const v8Dir = join(upstream.dir, 'v8');
		mkdirSync(join(v8Dir, '.git'), { recursive: true });
		writeFileSync(join(v8Dir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
		writeFileSync(join(v8Dir, 'BUILD.gn'), '# v8 build\n', 'utf8');

		// 2. Nested repo with .git pointer file (like a submodule/worktree)
		const skiaDir = join(upstream.dir, 'third_party', 'skia');
		mkdirSync(skiaDir, { recursive: true });
		writeFileSync(join(skiaDir, '.git'), 'gitdir: ../../.git/modules/skia\n', 'utf8');
		writeFileSync(join(skiaDir, 'skia.cc'), '// skia\n', 'utf8');

		// 3. Whitelisted out/ directory plus a globbed /out*/ directory plus stray file
		mkdirSync(join(upstream.dir, 'out', 'Default'), { recursive: true });
		writeFileSync(join(upstream.dir, 'out', 'Default', 'args.gn'), 'is_debug = false\n', 'utf8');
		mkdirSync(join(upstream.dir, 'out-release'), { recursive: true });
		writeFileSync(join(upstream.dir, 'out-release', 'args.gn'), 'is_debug = false\n', 'utf8');
		writeFileSync(join(upstream.dir, 'stray.tmp'), 'remove me\n', 'utf8');

		// Mark out/ and v8/ in .gitignore so --ignored path is exercised too.
		writeFileSync(join(upstream.dir, '.git', 'info', 'exclude'), '/out/\n/out-release/\n/v8/\n/third_party/skia/\n', 'utf8');

		const removed = cleanUntracked(upstream.dir, roots, conventions, undefined, true);
		expect(removed).toBe(1);
		expect(existsSync(join(upstream.dir, 'stray.tmp'))).toBe(false);
		expect(existsSync(join(v8Dir, 'BUILD.gn'))).toBe(true);
		expect(existsSync(join(skiaDir, 'skia.cc'))).toBe(true);
		expect(existsSync(join(upstream.dir, 'out', 'Default', 'args.gn'))).toBe(true);
		expect(existsSync(join(upstream.dir, 'out-release', 'args.gn'))).toBe(true);
	});

	it('does not crash when a whitelisted /out/ path is a regular file or non-existent', () => {
		const upstream = makeUpstream(makeTempRoot('exclude-regular-file'));
		const patchesDir = makeTempRoot('exclude-regular-patchset');
		makePatchSet(patchesDir, upstream);
		const config = loadConfig(patchesDir)!;
		const type = stubType({
			layout: {
				...stubProjectType.layout,
				cleanupWhitelist: ['/out/', '/missing-dir/', '/out*/']
			}
		});
		const conventions = loadConventions(type, patchesDir);
		const roots = ownedRootsOf(type, config.typeConfig);

		// Create a regular file named `out` (NOT a directory) and a stray file.
		writeFileSync(join(upstream.dir, 'out'), 'regular file, not a directory\n', 'utf8');
		writeFileSync(join(upstream.dir, 'stray.txt'), 'remove\n', 'utf8');
		writeFileSync(join(upstream.dir, '.git', 'info', 'exclude'), '/out\n', 'utf8');

		const removed = cleanUntracked(upstream.dir, roots, conventions, undefined, false);
		// `/out/` is a directory-only pattern so the regular file `out` and `stray.txt` are both removed without git pathspec crash.
		expect(removed).toBe(2);
		expect(existsSync(join(upstream.dir, 'out'))).toBe(false);
		expect(existsSync(join(upstream.dir, 'stray.txt'))).toBe(false);
	});
});

describe('LASTCHANGE invariant, deterministic single-repo SHAs, and ignored-but-tracked entries', () => {
	it('never emits Change-Id trailers on generated commits and keeps SHAs deterministic', () => {
		const upstreamA = makeUpstream(makeTempRoot('lastchange-a'));
		fixtureGit(upstreamA.dir, ['checkout', '--quiet', upstreamA.t1.sha]);
		const patchesA = makeTempRoot('lastchange-patches-a');
		makePatchSet(patchesA, upstreamA);
		const configA = loadConfig(patchesA)!;

		const loadedA = runSync({
			patchesDir: patchesA,
			resolution: { path: upstreamA.dir, source: 'flag', exists: true, warning: null },
			config: configA,
			type: stubProjectType,
			fresh: false,
			dryRun: false,
			verbose: false,
			out: makeOutput()
		});
		expect(loadedA.exitCode).toBe(0);
		expect(loadedA.branchTip).toBeTruthy();

		const log = runGit({
			args: ['log', '--format=%B', `${configA.pin.sha}..${loadedA.branchTip}`],
			cwd: upstreamA.dir
		});
		expect(log.status).toBe(0);
		expect(log.stdout).not.toMatch(/^\s*Change-Id:/im);

		// Re-running --fresh reproduces the exact same generated commit SHA.
		const reloadedA = runSync({
			patchesDir: patchesA,
			resolution: { path: upstreamA.dir, source: 'flag', exists: true, warning: null },
			config: configA,
			type: stubProjectType,
			fresh: true,
			dryRun: false,
			verbose: false,
			out: makeOutput()
		});
		expect(reloadedA.exitCode).toBe(0);
		expect(reloadedA.branchTip).toBe(loadedA.branchTip);
	});

	it('preserves ignored gitlinks (mode 160000) and ignored tracked regular files across load and save', () => {
		const upstream = makeUpstream(makeTempRoot('ignored-tracked-up'));
		fixtureGit(upstream.dir, ['checkout', '--quiet', upstream.t1.sha]);
		const childRepo = makeTempRoot('ignored-tracked-child');
		fixtureGit(childRepo, ['init', '--quiet', '--initial-branch=main', '.']);
		writeFileSync(join(childRepo, 'README.md'), 'child\n', 'utf8');
		const childHead = fixtureCommit(childRepo, 'child: init', '2026-01-01T00:00:00Z');

		// Add an ignored gitlink and an ignored tracked regular file on top of t1, then pin to it.
		writeFileSync(join(upstream.dir, '.gitignore'), '/third_party/sub\n/ignored-tracked.ts\n', 'utf8');
		writeFileSync(join(upstream.dir, 'ignored-tracked.ts'), 'export const original = 1;\n', 'utf8');
		fixtureGit(upstream.dir, ['add', '-f', '.gitignore', 'ignored-tracked.ts']);
		fixtureGit(upstream.dir, ['update-index', '--add', '--cacheinfo', `160000,${childHead},third_party/sub`]);
		mkdirSync(join(upstream.dir, 'third_party', 'sub'), { recursive: true });
		const commitEnv = {
			GIT_AUTHOR_DATE: '2026-01-10T00:00:00Z',
			GIT_COMMITTER_DATE: '2026-01-10T00:00:00Z',
			GIT_AUTHOR_NAME: 'Fixture',
			GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
			GIT_COMMITTER_NAME: 'Fixture',
			GIT_COMMITTER_EMAIL: 'fixture@example.invalid'
		};
		const commitResult = runGit({
			args: ['commit', '--quiet', '-m', 'upstream: add ignored gitlink and ignored tracked file'],
			cwd: upstream.dir,
			env: commitEnv
		});
		expect(commitResult.status).toBe(0);
		const newPinSha = fixtureGit(upstream.dir, ['rev-parse', 'HEAD']).stdout.trim();
		fixtureGit(upstream.dir, ['tag', 't-ignored', newPinSha]);

		const patchesDir = makeTempRoot('ignored-tracked-patches');
		makePatchSet(patchesDir, upstream);
		// Repoint codkit.json pin to t-ignored (base files from t1 are unchanged).
		const rawConfig = JSON.parse(readFileSync(join(patchesDir, 'codkit.json'), 'utf8')) as Record<string, unknown>;
		rawConfig['pin'] = { tag: 't-ignored', sha: newPinSha, date: '2026-01-10' };
		writeFileSync(join(patchesDir, 'codkit.json'), `${JSON.stringify(rawConfig, null, 2)}\n`, 'utf8');
		// Update pin header in all fixture patches so load/save match t-ignored.
		const patchDir = join(patchesDir, 'delta', 'patches');
		for (const name of [
			'source__app__browser__parts__example__examplePart.ts.ckpatch',
			'source__app__browser__parts__status__statusPart.ts.ckpatch',
			'source__app__browser__parts__statusbar__statusbarPart.ts.ckpatch'
		]) {
			const full = join(patchDir, name);
			if (existsSync(full)) {
				const text = readFileSync(full, 'utf8').replace(/^# pin: .*$/m, `# pin: t-ignored@${newPinSha}`);
				writeFileSync(full, text, 'utf8');
			}
		}
		fixtureCommit(patchesDir, 'fixture: repin to t-ignored', '2026-01-10T01:00:00Z');

		const config = loadConfig(patchesDir)!;
		const loaded = runSync({
			patchesDir,
			resolution: { path: upstream.dir, source: 'flag', exists: true, warning: null },
			config,
			type: stubProjectType,
			fresh: false,
			dryRun: false,
			verbose: false,
			out: makeOutput()
		});
		expect(loaded.exitCode).toBe(0);

		// Verify gitlink mode 160000 and ignored tracked file both survived load in the generated branch tree.
		const lsTree = runGit({ args: ['ls-tree', 'HEAD', 'third_party/sub', 'ignored-tracked.ts'], cwd: upstream.dir });
		expect(lsTree.stdout).toContain(`160000 commit ${childHead}\tthird_party/sub`);
		expect(lsTree.stdout).toContain('ignored-tracked.ts');

		// Edit the ignored tracked regular file inside a codkit marker block and add a pending header for save.
		writePendingHeader(patchesDir, 'ignored-tracked.ts', {
			id: 'CK-shell-901',
			layer: 'patch',
			type: 'extend',
			category: 'own',
			owner: 'shell-core',
			reason: 'test ignored tracked file save',
			link: 'none'
		});
		writeFileSync(
			join(upstream.dir, 'ignored-tracked.ts'),
			'export const original = 1;\n// codkit:begin CK-shell-901\nexport const added = 2;\n// codkit:end CK-shell-901\n',
			'utf8'
		);
		const saved = runSave({
			patchesDir,
			resolution: { path: upstream.dir, source: 'flag', exists: true, warning: null },
			config,
			type: stubProjectType,
			paths: ['ignored-tracked.ts'],
			commit: false,
			message: null,
			allowNewFile: [],
			verbose: false,
			out: makeOutput()
		});
		expect(saved.exitCode).toBe(0);
		expect(existsSync(join(patchesDir, 'delta', 'patches', 'ignored-tracked.ts.ckpatch'))).toBe(true);
		const lsTreeAfterSave = runGit({ args: ['ls-tree', 'HEAD', 'third_party/sub'], cwd: upstream.dir });
		expect(lsTreeAfterSave.stdout).toContain(`160000 commit ${childHead}\tthird_party/sub`);
	});
});
