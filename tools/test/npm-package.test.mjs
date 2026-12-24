import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function run(command, args, cwd = root) {
	const result = spawnSync(command, args, {
		cwd,
		encoding: 'utf8',
		windowsHide: true
	});
	if (result.error) throw result.error;
	assert.equal(result.status, 0, `${command} ${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`);
	return result.stdout;
}

test('npm distribution builds a self-contained @vibevm/codkit tarball with bundled @codkit/type-* packages', () => {
	const sandbox = mkdtempSync(join(tmpdir(), 'codkit-npm-pkg-test-'));
	const kitDir = join(sandbox, 'kit');
	const outDir = join(sandbox, 'npm');
	try {
		run(process.execPath, [join(root, 'tools', 'build-supply-kit.mjs'), '--out', kitDir]);
		const manifest = JSON.parse(readFileSync(join(kitDir, 'kit-manifest.json'), 'utf8'));
		run(process.execPath, [join(root, 'tools', 'build-npm-package.mjs'), '--kit-dir', kitDir, '--out', outDir]);

		const tarball = join(outDir, `vibevm-codkit-${manifest.version}.tgz`);
		assert.equal(existsSync(tarball), true, `expected tarball at ${tarball}`);

		const pkgJson = JSON.parse(run('tar', ['-xzOf', tarball, 'package/package.json']));
		assert.equal(pkgJson.name, '@vibevm/codkit');
		assert.equal(pkgJson.version, manifest.version);
		assert.equal(pkgJson.license, 'UPL-1.0');
		assert.deepEqual(pkgJson.bin, { codkit: 'bin/codkit.mjs' });
		assert.deepEqual(pkgJson.publishConfig, { access: 'public' });
		assert.equal(pkgJson.scripts, undefined);
		assert.equal(pkgJson.dependencies.typescript, '7.0.2', 'typescript must stay pinned to 7.0.2 for typescript/unstable/ast');
		assert.deepEqual(pkgJson.bundleDependencies, [
			'@codkit/type-api',
			'@codkit/type-brave',
			'@codkit/type-chromium',
			'@codkit/type-generic',
			'@codkit/type-npm-package',
			'@codkit/type-theia',
			'@codkit/type-vscode',
			'@codkit/type-vscode-extension'
		]);

		const entries = new Set(run('tar', ['-tzf', tarball]).trim().split('\n'));
		assert.equal(entries.has('package/npm-shrinkwrap.json'), false, 'root npm-shrinkwrap.json must be stripped');
		assert.equal(entries.has('package/bin/codkit.mjs'), true);
		assert.equal(entries.has('package/config/type-registry.json'), true);
		for (const bundled of pkgJson.bundleDependencies) {
			assert.equal(entries.has(`package/node_modules/${bundled}/package.json`), true, `missing bundled ${bundled}`);
		}
	} finally {
		rmSync(sandbox, { recursive: true, force: true });
	}
});
