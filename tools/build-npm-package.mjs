#!/usr/bin/env node

// Builds the standalone publishable npm package tarball for `@vibevm/codkit`
// from a pre-built supply kit (`target/supply-kit`).
//
// All six internal `@codkit/type-*` packages are bundled verbatim inside
// `node_modules/@codkit/` via npm's `bundleDependencies` so their SHA-256
// receipts in `config/type-registry.json` stay byte-identical and `npm install
// -g @vibevm/codkit` resolves only public dependencies (including the
// platform-specific `@resvg/resvg-js` optional binary) with zero install
// scripts.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_NAME = '@vibevm/codkit';

function usage() {
	process.stderr.write(
		'usage: node tools/build-npm-package.mjs [--kit-dir <dir>] [--out <dir>] [--smoke-test]\n'
	);
	process.exit(2);
}

function parseArgs(argv) {
	let kitDir = join(root, 'target', 'supply-kit');
	let outDir = join(root, 'target', 'npm-package');
	let smokeTest = false;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--kit-dir' && i + 1 < argv.length) {
			kitDir = resolve(argv[++i]);
		} else if (arg === '--out' && i + 1 < argv.length) {
			outDir = resolve(argv[++i]);
		} else if (arg === '--smoke-test') {
			smokeTest = true;
		} else {
			usage();
		}
	}
	return { kitDir, outDir, smokeTest };
}

function run(command, args, options = {}) {
	const result = spawnSync(command, args, {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		...options
	});
	if (result.error) throw result.error;
	if (result.status !== 0) {
		process.stderr.write(result.stdout ?? '');
		process.stderr.write(result.stderr ?? '');
		throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`);
	}
	return result;
}

function extractTarball(tarballPath, destDir) {
	mkdirSync(destDir, { recursive: true });
	run('tar', ['-xzf', tarballPath, '--strip-components=1', '-C', destDir]);
}

function buildNpmPackage(kitDir, outDir) {
	const manifestPath = join(kitDir, 'kit-manifest.json');
	if (!existsSync(manifestPath)) {
		throw new Error(`kit-manifest.json not found in ${kitDir}; run npm run kit first`);
	}
	const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
	const version = manifest.version;
	const codkitEntry = manifest.packages.find((pkg) => pkg.name === 'codkit');
	if (!codkitEntry) {
		throw new Error('supply kit manifest does not list the codkit package');
	}
	const internalEntries = manifest.packages.filter((pkg) => pkg.name.startsWith('@codkit/'));
	if (internalEntries.length === 0) {
		throw new Error('supply kit manifest lists no @codkit/* internal packages');
	}

	mkdirSync(outDir, { recursive: true });
	const stagingRoot = join(outDir, '.staging-npm');
	const pkgDir = join(stagingRoot, 'package');
	rmSync(stagingRoot, { recursive: true, force: true });

	try {
		extractTarball(resolve(kitDir, codkitEntry.file), pkgDir);

		// Drop the workspace shrinkwrap from the root of @vibevm/codkit so npm
		// resolves bundled @codkit/* packages locally while fetching public
		// dependencies (including platform-matched @resvg/resvg-js) normally.
		rmSync(join(pkgDir, 'npm-shrinkwrap.json'), { force: true });

		// Unpack every @codkit/* package verbatim under node_modules/@codkit/
		// so its file hashes match config/type-registry.json byte-for-byte.
		const bundledNames = [];
		for (const entry of internalEntries) {
			const tarball = resolve(kitDir, entry.file);
			if (!existsSync(tarball)) {
				throw new Error(`missing supply-kit tarball: ${tarball}`);
			}
			const targetDir = join(pkgDir, 'node_modules', ...entry.name.split('/'));
			extractTarball(tarball, targetDir);
			bundledNames.push(entry.name);
		}
		bundledNames.sort();

		const pkgJsonPath = join(pkgDir, 'package.json');
		const basePkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
		const files = (basePkg.files ?? []).filter((entry) => entry !== 'npm-shrinkwrap.json');

		const npmPkg = {
			name: PACKAGE_NAME,
			version,
			description: 'Standalone CLI for maintaining structured patch sets over upstream Git forks (VS Code, Theia, extensions, npm packages)',
			license: basePkg.license ?? 'UPL-1.0',
			type: basePkg.type ?? 'module',
			homepage: 'https://vibevm.org/codkit',
			repository: {
				type: 'git',
				url: 'https://github.com/vibevm/codkit.git'
			},
			bugs: {
				url: 'https://github.com/vibevm/codkit/issues'
			},
			keywords: ['codkit', 'patchset', 'fork', 'vscode', 'theia', 'vibevm', 'cli'],
			publishConfig: {
				access: 'public'
			},
			engines: basePkg.engines,
			bin: basePkg.bin,
			files,
			dependencies: basePkg.dependencies,
			bundleDependencies: bundledNames
		};
		writeFileSync(pkgJsonPath, `${JSON.stringify(npmPkg, null, '\t')}\n`, 'utf8');

		// Preserve executable bit on launchers.
		const binMjs = join(pkgDir, 'bin', 'codkit.mjs');
		if (existsSync(binMjs)) chmodSync(binMjs, 0o755);
		const binSh = join(pkgDir, 'bin', 'codkit');
		if (existsSync(binSh)) chmodSync(binSh, 0o755);

		const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
		const packed = run(npmCommand, ['pack', '--pack-destination', outDir, '--json'], {
			cwd: pkgDir,
			shell: process.platform === 'win32'
		});
		const info = JSON.parse(packed.stdout);
		const record = Array.isArray(info) ? info[0] : info;
		if (!record || typeof record.filename !== 'string') {
			throw new Error(`unexpected npm pack output: ${packed.stdout}`);
		}
		const tarballPath = join(outDir, record.filename);
		process.stdout.write(`built ${tarballPath} (${record.size} bytes, ${record.entryCount} entries)\n`);
		return { tarballPath, filename: record.filename, version, bundledNames };
	} finally {
		rmSync(stagingRoot, { recursive: true, force: true });
	}
}

function smokeTestTarball(tarballPath, expectedVersion) {
	const smokeDir = mkdtempSync(join(tmpdir(), 'codkit-npm-smoke-'));
	try {
		const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
		run(
			npmCommand,
			['install', '--prefix', smokeDir, '--no-audit', '--no-fund', '--ignore-scripts', tarballPath],
			{ cwd: smokeDir, shell: process.platform === 'win32' }
		);
		const binPath = join(smokeDir, 'node_modules', '.bin', process.platform === 'win32' ? 'codkit.cmd' : 'codkit');
		const typesOut = run(binPath, ['--json', 'types'], { cwd: smokeDir, shell: process.platform === 'win32' });
		const parsed = JSON.parse(typesOut.stdout);
		if (!parsed.ok || parsed.codkit?.version !== expectedVersion) {
			throw new Error(`unexpected codkit types response: ${typesOut.stdout}`);
		}
		const registry = JSON.parse(readFileSync(join(root, 'packages', 'codkit', 'config', 'type-registry.json'), 'utf8'));
		const expectedTypeCount = Array.isArray(registry.entries) ? registry.entries.length : 0;
		const types = parsed.data?.types ?? [];
		if (types.length < expectedTypeCount || types.some((entry) => entry.installed !== true || entry.problem !== null)) {
			throw new Error(`not all project types installed cleanly: ${JSON.stringify(types)}`);
		}
		const resvgCheck = run(
			process.execPath,
			[
				'-e',
				'const { Resvg } = require(process.argv[1]); const png = new Resvg("<svg xmlns=\\"http://www.w3.org/2000/svg\\" width=\\"16\\" height=\\"16\\"><rect width=\\"16\\" height=\\"16\\"/></svg>").render().asPng(); if (png.length < 32) process.exit(1); console.log("resvg ok:", png.length, "bytes");',
				join(smokeDir, 'node_modules', '@resvg', 'resvg-js')
			],
			{ cwd: smokeDir }
		);
		process.stdout.write(
			`smoke test ok: @vibevm/codkit@${expectedVersion}, ${types.length}/${expectedTypeCount} types verified, ${resvgCheck.stdout.trim()}\n`
		);
	} finally {
		rmSync(smokeDir, { recursive: true, force: true });
	}
}

function main() {
	const { kitDir, outDir, smokeTest } = parseArgs(process.argv.slice(2));
	const built = buildNpmPackage(kitDir, outDir);
	if (smokeTest) {
		smokeTestTarball(built.tarballPath, built.version);
	}
}

main();
