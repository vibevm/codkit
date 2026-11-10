// A release that needs no git-lfs and keeps every file (PROP-007
// ##PUBLISH-EMBED-LFS, ##DECISION-PUBLISH-EMBED-LFS): each pointer the tree
// gives to lfs becomes an ordinary blob of the object it names, in both forms
// of a history on the pin and in an export, from a fixture whose upstream
// carries git-lfs content the way VS Code does.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runGit } from '../../src/lib/gitx.ts';
import {
	LFS_ATTRIBUTES_PATH,
	LFS_ATTRIBUTES_WITHOUT_RULE,
	LFS_EXTRA,
	LFS_EXTRA_PATH,
	LFS_MACRO_PATH,
	LFS_SAMPLE,
	LFS_SAMPLE_PATH
} from '../fixtures/lfsUpstream.ts';
import type { LfsObject } from '../fixtures/lfsUpstream.ts';
import { makeCliFixture } from '../support/cliFixture.ts';
import type { CliFixture } from '../support/cliFixture.ts';
import {
	RELEASE_AUTHOR,
	configureRemote,
	excludeRuntime,
	gitOut,
	infoLines,
	invokePublish,
	lfsNeeds,
	messageFile,
	objectData,
	ownPatchSetCommit,
	plainGit,
	refSha,
	upstreamRemote
} from '../support/publishFixture.ts';
import type { PublishFlags } from '../support/publishFixture.ts';
import { cleanupTempRoots, makeTempRoot } from '../support/tmp.ts';

afterAll(cleanupTempRoots);

const EMBEDDED = [LFS_EXTRA_PATH, LFS_SAMPLE_PATH];
const EMBED_REPORT = { dropped: [], embedded: EMBEDDED, attributes: [LFS_ATTRIBUTES_PATH] };
/** The embedded tree differs from the kept one by the two blobs and the one attribute file, and loses no path. */
const EMBED_DIFF = `M\t${LFS_ATTRIBUTES_PATH}\nM\t${LFS_EXTRA_PATH}\nM\t${LFS_SAMPLE_PATH}`;
const EMBED_LINE = `embed-lfs: 2 git-lfs path(s) embedded from 2 object(s) of ${LFS_EXTRA.size + LFS_SAMPLE.size} byte(s), 1 attribute file(s) changed`;
const LFS_INSTALLED = runGit({ args: ['lfs', 'version'], cwd: process.cwd() }).status === 0;

let shared: CliFixture | null = null;

function lfsFixture(): CliFixture {
	if (shared === null) {
		shared = makeCliFixture('embed-lfs', { upstream: { lfs: 'rule' } });
		excludeRuntime(shared);
	}
	return shared;
}

describe('publish --embed-lfs in each form', () => {
	it('upstream history + generated history: one generated commit puts the objects in place of the pointers', async () => {
		const fixture = lfsFixture();
		const remote = upstreamRemote(fixture, 'embed-lfs-generated');
		configureRemote(fixture, remote);
		const sha = fixture.patchGit(['rev-parse', 'HEAD']).stdout.trim();
		const pin = fixture.upstream.t1.sha;

		const keep = await publishTwice(fixture, { bot: true, branch: 'release/keep' });
		const keepTip = tipOf(remote, 'release/keep', keep);
		expect(gitOut(remote, ['show', `${keepTip}:${LFS_SAMPLE_PATH}`])).toBe(LFS_SAMPLE.pointer.trimEnd());

		const embedded = await publishTwice(fixture, { bot: true, branch: 'release/embed-lfs', embedLfs: true });
		const tip = tipOf(remote, 'release/embed-lfs', embedded);
		// The pin, the same generated commits, then the one commit of --embed-lfs.
		expect(gitOut(remote, ['rev-list', '--parents', '-n', '1', tip])).toBe(`${tip} ${keepTip}`);
		expect(gitOut(remote, ['log', '-1', '--format=%B', tip])).toBe(
			`codkit: embed git-lfs content\n\nCodkit-Patchset-Commit: ${sha}\nCodkit-Upstream-Pin: t1@${pin}`
		);
		expect(gitOut(remote, ['log', '-1', '--format=%an <%ae>|%aI|%cI', tip])).toBe(
			`codkit <codkit@patchset.invalid>|${gitOut(remote, ['log', '-1', '--format=%cI', pin])}|${gitOut(remote, ['log', '-1', '--format=%cI', pin])}`
		);
		expect(gitOut(remote, ['diff-tree', '-r', '--name-status', keepTip, tip])).toBe(EMBED_DIFF);
		expectEmbedded(remote, tip);
		expect(objectData(embedded)).toMatchObject({ squash: null, lfs: EMBED_REPORT });
		expect(infoLines(embedded)).toEqual(
			expect.arrayContaining([
				`embed-lfs: ${LFS_ATTRIBUTES_PATH}: 1 rule(s) removed`,
				EMBED_LINE,
				`embed-lfs: ${keepTip.slice(0, 12)} -> ${tip.slice(0, 12)} (tree ${gitOut(remote, ['rev-parse', `${tip}^{tree}`]).slice(0, 12)})`
			])
		);
	}, 300_000);

	it('upstream history + one commit: the squashed tree carries the objects, every path kept', async () => {
		const fixture = lfsFixture();
		const remote = upstreamRemote(fixture, 'embed-lfs-squash');
		configureRemote(fixture, remote);
		const squash = squashFlags('embed-lfs-squash');

		const keep = await publishTwice(fixture, { ...squash, branch: 'release/keep' });
		const keepTip = tipOf(remote, 'release/keep', keep);
		const embedded = await publishTwice(fixture, { ...squash, branch: 'release/embed-lfs', embedLfs: true });
		const tip = tipOf(remote, 'release/embed-lfs', embedded);
		expect(gitOut(remote, ['rev-list', '--parents', '-n', '1', tip])).toBe(`${tip} ${fixture.upstream.t1.sha}`);
		expect(objectData(embedded)['squash']).toMatchObject({ parent: fixture.upstream.t1.sha, author: RELEASE_AUTHOR });
		expect(gitOut(remote, ['diff-tree', '-r', '--name-status', keepTip, tip])).toBe(EMBED_DIFF);
		expectEmbedded(remote, tip);
		expect(objectData(embedded)['lfs']).toEqual(EMBED_REPORT);
		expect(infoLines(embedded)).toContain(EMBED_LINE);
	}, 300_000);

	it('an export of one commit carries no git-lfs object and checks the files out without git-lfs', async () => {
		const fixture = lfsFixture();
		configureRemote(fixture, null);
		const path = join(makeTempRoot('embed-lfs-export'), 'release');
		const result = await invokePublish(fixture, { ...squashFlags('embed-lfs-export'), orphan: true, embedLfs: true, exportRepo: path });
		expect(result.exitCode, JSON.stringify(result.envelope.errors)).toBe(0);
		expect(objectData(result.envelope)).toMatchObject({ export: { kind: 'repository', path, lfsObjects: 0 }, lfs: EMBED_REPORT });
		expectEmbedded(path, 'HEAD');
		for (const [file, object] of [
			[LFS_SAMPLE_PATH, LFS_SAMPLE],
			[LFS_EXTRA_PATH, LFS_EXTRA]
		] as const)
			expect(readFileSync(join(path, ...file.split('/')))).toEqual(Buffer.from(object.content));
		expect(existsSync(join(path, '.git', 'lfs'))).toBe(false);
		expect(readFileSync(join(path, '.git', 'config'), 'utf8')).not.toMatch(/\[lfs\]|\[filter "lfs"\]/);
		expect(plainGit(path, ['status', '--porcelain'])).toMatchObject({ status: 0, stdout: '' });
		if (LFS_INSTALLED) expect(plainGit(path, ['lfs', 'ls-files'])).toMatchObject({ status: 0, stdout: '' });
	}, 300_000);
});

describe('publish --embed-lfs where it must not run, has nothing to do, or cannot', () => {
	it('refuses --embed-lfs with --no-lfs before any gate', async () => {
		const fixture = lfsFixture();
		// No bot flag: the refusal comes before the gate that asks for it.
		const refused = await invokePublish(fixture, { branch: 'release/both', noLfs: true, embedLfs: true });
		expect(refused.exitCode).toBe(2);
		expect(refused.envelope.errors).toEqual([
			expect.objectContaining({ code: 'CK-E-CONFIG', message: '--no-lfs and --embed-lfs exclude each other' })
		]);
	}, 300_000);

	it('changes nothing on a tree without git-lfs content: no commit, the same tree, a line that says so', async () => {
		const fixture = makeCliFixture('embed-lfs-none');
		excludeRuntime(fixture);
		ownPatchSetCommit(fixture, 'embed-lfs-none');
		const remote = upstreamRemote(fixture, 'embed-lfs-none');
		configureRemote(fixture, remote);

		const plain = await invokePublish(fixture, { bot: true, branch: 'release/generated' });
		expect(plain.exitCode, JSON.stringify(plain.envelope.errors)).toBe(0);
		const same = await invokePublish(fixture, { bot: true, branch: 'release/generated', embedLfs: true });
		expect(same.exitCode, JSON.stringify(same.envelope.errors)).toBe(0);
		expect(same.envelope.data).toMatchObject({
			status: 'up-to-date',
			tip: objectData(plain.envelope)['tip'],
			lfs: { dropped: [], embedded: [], attributes: [] }
		});
		expect(infoLines(same.envelope)).toContain('embed-lfs: the tree carries no git-lfs content and no git-lfs rule; nothing was embedded');
	}, 300_000);

	it('fails closed on a rule the rewrite does not remove, and pushes nothing', async (context) => {
		// The macro sits in the top-level .gitattributes, which check-tree reads
		// to refuse a tree that needs git-lfs where git-lfs is not installed.
		if (!LFS_INSTALLED) context.skip('git-lfs is not installed: check-tree refuses a tree whose top-level .gitattributes names filter=lfs');
		const fixture = makeCliFixture('embed-lfs-macro', { upstream: { lfs: 'macro' } });
		excludeRuntime(fixture);
		const remote = upstreamRemote(fixture, 'embed-lfs-macro');
		configureRemote(fixture, remote);
		const rule = '.gitattributes:1 ([attr]lfsdata filter=lfs diff=lfs merge=lfs -text)';

		for (const flags of [
			{ bot: true, branch: 'release/generated', embedLfs: true },
			{ ...squashFlags('embed-lfs-macro'), branch: 'release/squashed', embedLfs: true }
		]) {
			const refused = await invokePublish(fixture, flags);
			expect(refused.exitCode).toBe(1);
			expect(refused.envelope.data).toMatchObject({
				status: 'lfs-failed',
				tip: null,
				lfs: { dropped: [], embedded: [LFS_MACRO_PATH], attributes: [] }
			});
			// The embedded path is still given to lfs by the macro, which names the rule.
			expect(refused.envelope.errors).toEqual([
				expect.objectContaining({
					code: 'CK-E-CONFIG',
					message: `--embed-lfs left ${LFS_MACRO_PATH} to git-lfs: its filter still resolves to lfs; the rule comes from ${rule}`
				})
			]);
			expect(refused.envelope.errors[0]?.hint).toContain('nothing was pushed or exported');
			expect(refSha(remote, `refs/heads/${flags.branch}`)).toBeNull();
		}
	}, 300_000);
});

/** The tip carries the object of each git-lfs path as its blob, no pointer and no rule. */
function expectEmbedded(repository: string, commit: string): void {
	for (const [path, object] of [
		[LFS_SAMPLE_PATH, LFS_SAMPLE],
		[LFS_EXTRA_PATH, LFS_EXTRA]
	] as const)
		expect(gitOut(repository, ['rev-parse', `${commit}:${path}`])).toBe(blobId(object));
	expect(gitOut(repository, ['show', `${commit}:${LFS_ATTRIBUTES_PATH}`])).toBe(LFS_ATTRIBUTES_WITHOUT_RULE.trimEnd());
	expect(lfsNeeds(repository, commit)).toEqual({ filtered: [], pointers: [], rules: [] });
}

/** The SHA-1 git gives a blob of the object's bytes. */
function blobId(object: LfsObject): string {
	return createHash('sha1').update(`blob ${object.size}\0`).update(object.content).digest('hex');
}

function squashFlags(label: string): PublishFlags {
	return { bot: true, squash: true, author: RELEASE_AUTHOR, messageFile: messageFile(label), scrub: true };
}

/** A publish and its repeat: the repeat answers up-to-date with the same tip. */
async function publishTwice(fixture: CliFixture, flags: PublishFlags): Promise<Awaited<ReturnType<typeof invokePublish>>['envelope']> {
	const first = await invokePublish(fixture, flags);
	expect(first.exitCode, JSON.stringify(first.envelope.errors)).toBe(0);
	expect(first.envelope.data).toMatchObject({ status: 'published', pushedBranch: true });
	const repeat = await invokePublish(fixture, flags);
	expect(repeat.exitCode, JSON.stringify(repeat.envelope.errors)).toBe(0);
	expect(repeat.envelope.data).toMatchObject({ status: 'up-to-date', tip: objectData(first.envelope)['tip'], pushedBranch: false });
	return first.envelope;
}

function tipOf(remote: string, branch: string, envelope: Awaited<ReturnType<typeof invokePublish>>['envelope']): string {
	const tip = refSha(remote, `refs/heads/${branch}`);
	expect(tip).toMatch(/^[0-9a-f]{40}$/);
	expect(tip).toBe(objectData(envelope)['tip']);
	return tip ?? '';
}
