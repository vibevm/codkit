import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runGit } from '../../src/lib/gitx.ts';
import {
	HYDRATED_DIGEST_PATTERN,
	cleanGitattributesBytes,
	computeHydratedTreeDigest,
	gitBlobSha1,
	isGitattributesPath,
	parseLfsPointer
} from '../../src/lib/hydratedTree.ts';
import { exportNoLfsMirror } from '../../src/lib/mirrorExportNoLfs.ts';

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: readonly string[]): string {
	const res = runGit({
		cwd,
		args,
		env: {
			GIT_AUTHOR_NAME: 'Test',
			GIT_AUTHOR_EMAIL: 'test@example.invalid',
			GIT_COMMITTER_NAME: 'Test',
			GIT_COMMITTER_EMAIL: 'test@example.invalid',
			GIT_AUTHOR_DATE: '2026-06-01T12:00:00Z',
			GIT_COMMITTER_DATE: '2026-06-01T12:00:00Z'
		}
	});
	expect(res.status, `git ${args.join(' ')}: ${res.stderr}`).toBe(0);
	return res.stdout.trim();
}

function makeLfsPointer(payload: Buffer): { readonly oid: string; readonly pointerText: string } {
	const oid = createHash('sha256').update(payload).digest('hex');
	return {
		oid,
		pointerText: `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${payload.length}\n`
	};
}

function writeLfsObject(repoDir: string, oid: string, payload: Buffer, rootOverride?: string): void {
	const base = rootOverride ?? join(repoDir, '.git', 'lfs', 'objects');
	const dir = join(base, oid.slice(0, 2), oid.slice(2, 4));
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, oid), payload);
}

describe('hydratedTree', () => {
	it('recognizes root and nested .gitattributes paths', () => {
		expect(isGitattributesPath('.gitattributes')).toBe(true);
		expect(isGitattributesPath('extensions/copilot/.gitattributes')).toBe(true);
		expect(isGitattributesPath('src/foo.gitattributes')).toBe(false);
		expect(isGitattributesPath('src/README.md')).toBe(false);
	});

	it('strips LFS attributes while preserving non-LFS rules and idempotency', () => {
		const raw = Buffer.from(
			['* text=auto', '*.bin filter=lfs diff=lfs merge=lfs -text', '*.png filter=lfs diff=lfs merge=lfs', 'docs/*.md text eol=lf', ''].join(
				'\n'
			),
			'utf8'
		);
		const once = cleanGitattributesBytes(raw);
		expect(once.changed).toBe(true);
		expect(Buffer.from(once.bytes).toString('utf8')).toBe(['* text=auto', '*.bin -text', 'docs/*.md text eol=lf', ''].join('\n'));
		const twice = cleanGitattributesBytes(once.bytes);
		expect(twice.changed).toBe(false);
		expect(Buffer.from(twice.bytes)).toEqual(Buffer.from(once.bytes));
	});

	it('parses valid Git LFS v1 pointers and rejects non-pointers', () => {
		const payload = Buffer.from('binary-asset-content-1234567890');
		const { oid, pointerText } = makeLfsPointer(payload);
		expect(parseLfsPointer(Buffer.from(pointerText, 'utf8'))).toEqual({ oid, size: payload.length });
		expect(parseLfsPointer(Buffer.from('ordinary text\n', 'utf8'))).toBeNull();
		expect(parseLfsPointer(Buffer.from('version https://git-lfs.github.com/spec/v1\n', 'utf8'))).toBeNull();
	});

	it('produces byte-identical hydratedTreeDigest across LFS repo and no-LFS mirror export', async () => {
		const root = mkdtempSync(join(tmpdir(), 'codkit-hydrated-unit-'));
		roots.push(root);
		const canonical = join(root, 'canonical');
		const extraLfs = join(root, 'extra-lfs');
		const exported = join(root, 'exported-no-lfs');
		mkdirSync(canonical, { recursive: true });

		git(canonical, ['init', '-b', 'main']);
		const binaryA = Buffer.from('FAKE-BINARY-PAYLOAD-A-'.repeat(64));
		const binaryB = Buffer.from('FAKE-BINARY-PAYLOAD-B-'.repeat(128));
		const ptrA = makeLfsPointer(binaryA);
		const ptrB = makeLfsPointer(binaryB);

		// Commit 1: root .gitattributes + nested .gitattributes + LFS pointers stored directly as blobs.
		writeFileSync(join(canonical, '.gitattributes'), '* text=auto\n*.dat filter=lfs diff=lfs merge=lfs -text\n');
		mkdirSync(join(canonical, 'sub'), { recursive: true });
		writeFileSync(join(canonical, 'sub', '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs\n');
		writeFileSync(join(canonical, 'asset.dat'), ptrA.pointerText);
		writeFileSync(join(canonical, 'sub', 'nested.bin'), ptrB.pointerText);
		writeFileSync(join(canonical, 'hello.txt'), 'hello world\n');

		git(canonical, ['add', '.']);
		git(canonical, ['commit', '-m', 'initial with lfs pointers']);
		git(canonical, ['tag', '1.0.0']);
		const canonSha = git(canonical, ['rev-parse', '1.0.0']);

		// Missing LFS object must fail loudly.
		expect(() => computeHydratedTreeDigest(canonical, canonSha)).toThrow(/missing local LFS object/i);

		// Put binaryA in repo's .git/lfs/objects and binaryB in extraLfs.
		writeLfsObject(canonical, ptrA.oid, binaryA);
		writeLfsObject(canonical, ptrB.oid, binaryB, extraLfs);

		const canonDigest = computeHydratedTreeDigest(canonical, canonSha, { extraLfsDirs: [extraLfs] });
		expect(canonDigest.digest).toMatch(HYDRATED_DIGEST_PATTERN);
		expect(canonDigest.lfsPointerCount).toBe(2);
		expect(canonDigest.normalizedGitattributesCount).toBe(2);

		// Export via mirrorExportNoLfs and confirm exact digest equality and real embedded blobs.
		const exportResult = await exportNoLfsMirror({
			sourceDir: canonical,
			outDir: exported,
			extraLfsDirs: [extraLfs],
			verifyTag: '1.0.0'
		});
		expect(exportResult.embeddedLfsObjects).toBe(2);
		expect(exportResult.remainingLfsPointers).toBe(0);
		expect(exportResult.cleanedGitattributesFiles).toBe(2);
		expect(exportResult.hydratedTreeDigest).toBe(canonDigest.digest);
		expect(exportResult.exportedTagSha).not.toBe(canonSha);

		const exportedSha = git(exported, ['rev-parse', '1.0.0']);
		const exportedDigest = computeHydratedTreeDigest(exported, exportedSha);
		expect(exportedDigest.digest).toBe(canonDigest.digest);
		expect(exportedDigest.lfsPointerCount).toBe(0);
		expect(exportedDigest.normalizedGitattributesCount).toBe(0);

		// Verify embedded blob SHA-1 matches gitBlobSha1(binaryA).
		const embeddedBlobSha = git(exported, ['rev-parse', '1.0.0:asset.dat']);
		expect(embeddedBlobSha).toBe(gitBlobSha1(binaryA));

		// Corrupting an LFS object must be caught by SHA-256 verification.
		writeLfsObject(canonical, ptrA.oid, Buffer.from('CORRUPTED-BYTES'.padEnd(binaryA.length, 'X')));
		expect(() => computeHydratedTreeDigest(canonical, canonSha, { extraLfsDirs: [extraLfs] })).toThrow(/has sha256 .* expected/i);
	});
});
