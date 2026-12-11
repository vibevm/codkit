import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runGit } from '../../src/lib/gitx.ts';

const CODKIT_BIN = resolve(import.meta.dirname, '../../bin/codkit.mjs');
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

function runCodkit(
	args: readonly string[],
	cwd?: string
): { readonly status: number; readonly stdout: string; readonly stderr: string; readonly json: any } {
	const res = spawnSync(process.execPath, [CODKIT_BIN, '--json', ...args], {
		cwd,
		encoding: 'utf8',
		timeout: 30_000,
		windowsHide: true
	});
	let json: any = null;
	try {
		json = JSON.parse(res.stdout);
	} catch {
		json = null;
	}
	return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr, json };
}

function makeLfsPointer(payload: Buffer): { readonly oid: string; readonly pointerText: string } {
	const oid = createHash('sha256').update(payload).digest('hex');
	return {
		oid,
		pointerText: `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${payload.length}\n`
	};
}

describe('hydrated-mirror end-to-end workflow', () => {
	it('computes pin-digest, exports no-lfs mirror, runs check-tree/status/load/verify/save/clone, and enforces mirror guards', () => {
		const root = mkdtempSync(join(tmpdir(), 'codkit-hydrated-e2e-'));
		roots.push(root);
		const canonical = join(root, 'upstream-lfs');
		const mirror = join(root, 'upstream-no-lfs');
		const clonedMirror = join(root, 'cloned-no-lfs');
		const patches = join(root, 'patchset');
		mkdirSync(canonical, { recursive: true });
		mkdirSync(patches, { recursive: true });

		// 1. Build canonical upstream repo whose ROOT commit carries an LFS pointer
		// (so LFS removal rewrites BOTH the pin commit AND the upstream anchor commit).
		git(canonical, ['init', '-b', 'main']);
		const binary = Buffer.from('UPSTREAM-LFS-PAYLOAD-'.repeat(100));
		const ptr = makeLfsPointer(binary);
		writeFileSync(join(canonical, '.gitattributes'), '* text=auto\n*.bin filter=lfs diff=lfs merge=lfs -text\n');
		mkdirSync(join(canonical, 'nested'), { recursive: true });
		writeFileSync(join(canonical, 'nested', '.gitattributes'), '*.dat filter=lfs diff=lfs merge=lfs\n');
		writeFileSync(join(canonical, 'asset.bin'), ptr.pointerText);
		writeFileSync(join(canonical, 'src.ts'), 'export function greet(): string {\n\treturn "upstream";\n}\n');
		git(canonical, ['add', '.']);
		git(canonical, ['commit', '-m', 'root commit with lfs']);
		const anchorSha = git(canonical, ['rev-parse', 'HEAD']);

		writeFileSync(join(canonical, 'src.ts'), 'export function greet(): string {\n\treturn "upstream v1";\n}\n');
		git(canonical, ['add', 'src.ts']);
		git(canonical, ['commit', '-m', 'release 1.0.0']);
		git(canonical, ['tag', '1.0.0']);
		const pinSha = git(canonical, ['rev-parse', '1.0.0']);
		const pinDate = git(canonical, ['show', '-s', '--format=%cs', pinSha]);

		// Populate local LFS cache in canonical repo.
		const lfsDir = join(canonical, '.git', 'lfs', 'objects', ptr.oid.slice(0, 2), ptr.oid.slice(2, 4));
		mkdirSync(lfsDir, { recursive: true });
		writeFileSync(join(lfsDir, ptr.oid), binary);

		// 2. Build a minimal schema-4 generic patchset pinned to canonical pinSha & anchorSha.
		git(patches, ['init', '-b', 'main']);
		writeFileSync(
			join(patches, 'codkit.json'),
			`${JSON.stringify(
				{
					codkitConfig: 4,
					discipline: 'minimal-intervention@1',
					pin: { tag: '1.0.0', sha: pinSha, date: pinDate },
					upstreamAnchorCommit: anchorSha,
					type: 'generic',
					typeConfig: { ownRoot: 'own' },
					generatedBranchPrefix: 'codkit/applied/',
					cycleBranchPrefix: 'codkit/cycle/',
					releaseRefPrefix: 'codkit/release/'
				},
				null,
				2
			)}\n`
		);
		mkdirSync(join(patches, 'delta', 'own'), { recursive: true });
		mkdirSync(join(patches, 'delta', 'patches'), { recursive: true });
		writeFileSync(
			join(patches, 'delta', 'owners.json'),
			`${JSON.stringify({ codkitOwners: 1, owners: { core: { display: 'Core Team' } } }, null, 2)}\n`
		);
		writeFileSync(
			join(patches, 'delta', 'own', 'patchset.delta.json'),
			`${JSON.stringify({ codkitOwnManifest: 2, units: [], serviceOverrides: [] }, null, 2)}\n`
		);
		git(patches, ['add', '.']);
		git(patches, ['commit', '-m', 'initial patchset']);

		// 3. Record pin.hydratedTreeDigest from the canonical repo.
		const digestRes = runCodkit(['--patches-dir', patches, '--fork-dir', canonical, 'config', 'pin-digest', '--write']);
		expect(digestRes.status, digestRes.stderr || digestRes.stdout).toBe(0);
		expect(digestRes.json.data.written).toBe(true);
		const expectedDigest = digestRes.json.data.hydratedTreeDigest;
		expect(expectedDigest).toMatch(/^v1:[0-9a-f]{64}$/);
		git(patches, ['add', 'codkit.json']);
		git(patches, ['commit', '-m', 'record hydratedTreeDigest']);

		// 4. Export an offline LFS-free mirror using `codkit mirror export-no-lfs`.
		const exportRes = runCodkit(['--offline', 'mirror', 'export-no-lfs', '--source', canonical, '--out', mirror, '--verify-tag', '1.0.0']);
		expect(exportRes.status, exportRes.stderr || exportRes.stdout).toBe(0);
		expect(exportRes.json.data.remainingLfsPointers).toBe(0);
		expect(exportRes.json.data.embeddedLfsObjects).toBe(1);
		expect(exportRes.json.data.hydratedTreeDigest).toBe(expectedDigest);
		const mirrorTagSha = exportRes.json.data.exportedTagSha as string;
		expect(mirrorTagSha).not.toBe(pinSha);

		// Confirm canonical anchor was indeed rewritten in the mirror.
		expect(runGit({ cwd: mirror, args: ['cat-file', '-e', anchorSha] }).status).not.toBe(0);

		// 5. check-tree --offline on the LFS-free mirror passes with hydrated-mirror resolution.
		const checkRes = runCodkit(['--offline', '--patches-dir', patches, '--fork-dir', mirror, 'check-tree']);
		expect(checkRes.status, checkRes.stderr || checkRes.stdout).toBe(0);
		expect(checkRes.json.data.pinResolution).toBe('hydrated-mirror');
		expect(checkRes.json.data.localPinSha).toBe(mirrorTagSha);

		// 6. status --offline --json exposes pinResolution and localPinSha while preserving canonical pin.sha.
		const statusRes = runCodkit(['--offline', '--patches-dir', patches, '--fork-dir', mirror, 'status']);
		expect(statusRes.status, statusRes.stderr || statusRes.stdout).toBe(0);
		expect(statusRes.json.data.pinResolution).toBe('hydrated-mirror');
		expect(statusRes.json.data.localPinSha).toBe(mirrorTagSha);
		expect(statusRes.json.data.pin.sha).toBe(pinSha);

		// 7. load --offline and verify --offline succeed on the mirror.
		const loadRes = runCodkit(['--offline', '--patches-dir', patches, '--fork-dir', mirror, 'load']);
		expect(loadRes.status, loadRes.stderr || loadRes.stdout).toBe(0);
		const verifyRes = runCodkit(['--offline', '--patches-dir', patches, '--fork-dir', mirror, 'verify']);
		expect(verifyRes.status, verifyRes.stderr || verifyRes.stdout).toBe(0);

		// 8. Edit an ordinary upstream file with markers and save against the mirror:
		// extracted .ckpatch must carry canonical pinSha, and generated commit must carry both trailers.
		const markerRes = runCodkit([
			'--offline',
			'--patches-dir',
			patches,
			'--fork-dir',
			mirror,
			'marker',
			'new',
			'src.ts',
			'--id',
			'CK-app-001',
			'--type',
			'modify',
			'--owner',
			'core',
			'--reason',
			'greet product',
			'--line',
			'2'
		]);
		expect(markerRes.status, markerRes.stderr || markerRes.stdout).toBe(0);
		const edited = readFileSync(join(mirror, 'src.ts'), 'utf8').replace(
			'// codkit:end CK-app-001',
			'\tconst tag = "product";\n// codkit:end CK-app-001'
		);
		writeFileSync(join(mirror, 'src.ts'), edited);

		const saveRes = runCodkit(['--offline', '--patches-dir', patches, '--fork-dir', mirror, 'save']);
		expect(saveRes.status, saveRes.stderr || saveRes.stdout).toBe(0);
		const patchPath = join(patches, 'delta', 'patches', 'src.ts.ckpatch');
		expect(existsSync(patchPath)).toBe(true);
		const patchText = readFileSync(patchPath, 'utf8');
		expect(patchText).toContain(`# pin: 1.0.0@${pinSha}`);
		expect(patchText).not.toContain(mirrorTagSha);

		// Generated commit trailer carries canonical Codkit-Upstream-Pin AND Codkit-Local-Pin.
		const commitBody = git(mirror, ['log', '-1', '--format=%B', 'codkit/applied/1.0.0']);
		expect(commitBody).toContain(`Codkit-Upstream-Pin: 1.0.0@${pinSha}`);
		expect(commitBody).toContain(`Codkit-Local-Pin: ${mirrorTagSha}`);

		// verify --offline still passes after save.
		const verifyAfterSave = runCodkit(['--offline', '--patches-dir', patches, '--fork-dir', mirror, 'verify']);
		expect(verifyAfterSave.status, verifyAfterSave.stderr || verifyAfterSave.stdout).toBe(0);

		// 9. Saving edits to .gitattributes against a hydrated mirror is refused.
		const attrPath = join(mirror, '.gitattributes');
		const origAttr = readFileSync(attrPath, 'utf8');
		writeFileSync(attrPath, `${origAttr}# local edit\n`);
		const saveAttrRes = runCodkit(['--offline', '--patches-dir', patches, '--fork-dir', mirror, 'save']);
		expect(saveAttrRes.status).toBe(1);
		expect(JSON.stringify(saveAttrRes.json)).toContain('hydrated no-LFS mirror');
		writeFileSync(attrPath, origAttr);

		// 10. cycle start and rebase-onto-pin refuse hydrated mirrors with exit 2.
		const cycleRes = runCodkit(['--offline', '--patches-dir', patches, '--fork-dir', mirror, 'cycle', 'start', '1.0.0']);
		expect(cycleRes.status).toBe(2);
		expect(JSON.stringify(cycleRes.json)).toContain('CK-E-CONFIG');

		const rebaseRes = runCodkit(['--offline', '--patches-dir', patches, '--fork-dir', mirror, 'rebase-onto-pin']);
		expect(rebaseRes.status).toBe(2);
		expect(JSON.stringify(rebaseRes.json)).toContain('CK-E-CONFIG');

		// 11. codkit clone --offline --upstream-local <mirror> checks out mirrorTagSha cleanly.
		const cloneRes = runCodkit(['--offline', '--patches-dir', patches, '--fork-dir', clonedMirror, '--upstream-local', mirror, 'clone']);
		expect(cloneRes.status, cloneRes.stderr || cloneRes.stdout).toBe(0);
		expect(git(clonedMirror, ['rev-parse', 'HEAD'])).toBe(mirrorTagSha);
	});
});
