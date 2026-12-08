#!/usr/bin/env node

// Builds standalone offline release bundles for Codkit from a pre-built supply kit.
// Each bundle contains `bin/codkit` (plus `bin/codkit.cmd` and `bin/codkit.ps1` on
// Windows) and a self-contained `node_modules/` with the platform's native
// `@resvg/resvg-js` binary, ready to unpack and run with zero network access.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const TARGETS = {
	'linux-x64': { os: 'linux', cpu: 'x64', libc: 'glibc', resvg: 'resvg-js-linux-x64-gnu', archive: 'tar.gz' },
	'linux-arm64': { os: 'linux', cpu: 'arm64', libc: 'glibc', resvg: 'resvg-js-linux-arm64-gnu', archive: 'tar.gz' },
	'linux-x64-musl': { os: 'linux', cpu: 'x64', libc: 'musl', resvg: 'resvg-js-linux-x64-musl', archive: 'tar.gz' },
	'darwin-x64': { os: 'darwin', cpu: 'x64', libc: null, resvg: 'resvg-js-darwin-x64', archive: 'tar.gz' },
	'darwin-arm64': { os: 'darwin', cpu: 'arm64', libc: null, resvg: 'resvg-js-darwin-arm64', archive: 'tar.gz' },
	'win32-x64': { os: 'win32', cpu: 'x64', libc: null, resvg: 'resvg-js-win32-x64-msvc', archive: 'zip' },
	'win32-arm64': { os: 'win32', cpu: 'arm64', libc: null, resvg: 'resvg-js-win32-arm64-msvc', archive: 'zip' }
};

function usage() {
	process.stderr.write(
		'usage: node tools/build-release-bundle.mjs --target <name|all> [--kit-dir <dir>] [--out <dir>]\n' +
			`targets: ${Object.keys(TARGETS).join(', ')}\n`
	);
	process.exit(2);
}

function parseArgs(argv) {
	let target = null;
	let kitDir = join(root, 'target', 'supply-kit');
	let outDir = join(root, 'target', 'release-bundles');
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--target' && i + 1 < argv.length) {
			target = argv[++i];
		} else if (arg === '--kit-dir' && i + 1 < argv.length) {
			kitDir = resolve(argv[++i]);
		} else if (arg === '--out' && i + 1 < argv.length) {
			outDir = resolve(argv[++i]);
		} else {
			usage();
		}
	}
	if (!target) usage();
	const selected = target === 'all' ? Object.keys(TARGETS) : [target];
	for (const name of selected) {
		if (!Object.prototype.hasOwnProperty.call(TARGETS, name)) {
			process.stderr.write(`unknown target: ${name}\n`);
			usage();
		}
	}
	return { selected, kitDir, outDir };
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

function writeLaunchers(bundleDir, isWindows) {
	const binDir = join(bundleDir, 'bin');
	mkdirSync(binDir, { recursive: true });

	const posixLauncher = [
		'#!/bin/sh',
		'# Codkit launcher of the offline bundle: runs the Codkit this bundle installed.',
		'here=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)',
		'if ! command -v node >/dev/null 2>&1; then',
		"\techo 'error CK-E-DEPS-MISSING: node is not available on PATH' >&2",
		"\techo 'hint: install Node.js 22.6 or newer' >&2",
		'\texit 2',
		'fi',
		'exec node "$here/node_modules/codkit/bin/codkit.mjs" "$@"',
		''
	].join('\n');
	const posixPath = join(binDir, 'codkit');
	writeFileSync(posixPath, posixLauncher, 'utf8');
	chmodSync(posixPath, 0o755);

	if (isWindows) {
		const cmdLauncher = [
			'@echo off',
			'where node >nul 2>nul || (echo error CK-E-DEPS-MISSING: node is not available on PATH 1>&2 & echo hint: install Node.js 22.6 or newer 1>&2 & exit /b 2)',
			'node "%~dp0..\\node_modules\\codkit\\bin\\codkit.mjs" %*',
			''
		].join('\r\n');
		writeFileSync(join(binDir, 'codkit.cmd'), cmdLauncher, 'utf8');

		const ps1Launcher = [
			"& (Join-Path $PSScriptRoot '..\\node_modules\\codkit\\bin\\codkit.ps1') @args",
			'exit $LASTEXITCODE',
			''
		].join('\r\n');
		writeFileSync(join(binDir, 'codkit.ps1'), ps1Launcher, 'utf8');
	}
}

function writeReadme(bundleDir, version, targetName, isWindows) {
	const lines = [
		`Codkit ${version} (${targetName}) offline bundle`,
		'',
		'Requirements:',
		'  - Node.js 22.6 or newer',
		'  - git',
		'',
		'Usage:',
		isWindows
			? '  Add the bin\\ directory to PATH and run: codkit types'
			: '  Add the bin/ directory to PATH and run: codkit types',
		''
	];
	writeFileSync(join(bundleDir, 'README.txt'), lines.join(isWindows ? '\r\n' : '\n'), 'utf8');
}

function createArchive(stagingParent, folderName, archiveType, destinationFile) {
	rmSync(destinationFile, { force: true });
	if (archiveType === 'tar.gz') {
		run('tar', ['-czf', destinationFile, '-C', stagingParent, folderName]);
		return;
	}
	if (process.platform === 'win32') {
		const source = join(stagingParent, folderName);
		run('powershell', [
			'-NoLogo',
			'-NoProfile',
			'-NonInteractive',
			'-Command',
			`Compress-Archive -Path '${source.replace(/'/g, "''")}' -DestinationPath '${destinationFile.replace(/'/g, "''")}' -Force`
		]);
		return;
	}
	const zipProbe = spawnSync('zip', ['-v'], { stdio: 'ignore' });
	if (zipProbe.status === 0) {
		run('zip', ['-qr', destinationFile, folderName], { cwd: stagingParent });
		return;
	}
	// Portable fallback using Python's zipfile module.
	run(
		'python3',
		[
			'-c',
			'import os, sys, zipfile\n' +
				'parent, folder, dest = sys.argv[1], sys.argv[2], sys.argv[3]\n' +
				'root = os.path.join(parent, folder)\n' +
				'with zipfile.ZipFile(dest, "w", zipfile.ZIP_DEFLATED) as zf:\n' +
				'    for dirpath, _, filenames in os.walk(root):\n' +
				'        for fn in sorted(filenames):\n' +
				'            full = os.path.join(dirpath, fn)\n' +
				'            arc = os.path.relpath(full, parent)\n' +
				'            zf.write(full, arc)\n',
			stagingParent,
			folderName,
			destinationFile
		],
		{ cwd: stagingParent }
	);
}

function buildTarget(targetName, spec, manifest, kitDir, outDir) {
	const version = manifest.version;
	const folderName = `codkit-${version}-${targetName}`;
	const stagingParent = join(outDir, `.staging-${targetName}`);
	const bundleDir = join(stagingParent, folderName);
	rmSync(stagingParent, { recursive: true, force: true });
	mkdirSync(bundleDir, { recursive: true });

	const tarballs = manifest.packages.map((pkg) => resolve(kitDir, pkg.file));
	for (const tarball of tarballs) {
		if (!existsSync(tarball)) throw new Error(`missing supply-kit tarball: ${tarball}`);
	}

	const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
	const installArgs = [
		'install',
		'--prefix',
		bundleDir,
		'--omit=dev',
		'--no-audit',
		'--no-fund',
		`--os=${spec.os}`,
		`--cpu=${spec.cpu}`,
		...(spec.libc ? [`--libc=${spec.libc}`] : []),
		...tarballs
	];
	// npm 10+ skips native optional deps when targeting a foreign OS unless --force is set on cross-installs.
	const isCross = spec.os !== process.platform || spec.cpu !== process.arch || spec.libc === 'musl';
	if (isCross) installArgs.push('--force');

	run(npmCommand, installArgs, { cwd: bundleDir, shell: process.platform === 'win32' });

	const resvgDir = join(bundleDir, 'node_modules', '@resvg', spec.resvg);
	if (!existsSync(resvgDir)) {
		throw new Error(`expected native binary package @resvg/${spec.resvg} was not installed for ${targetName}`);
	}

	const isWindows = spec.os === 'win32';
	if (!isWindows) {
		// Keep POSIX bundles clean (bin/ + node_modules/ + README.txt), matching v1.0.0.
		rmSync(join(bundleDir, 'package.json'), { force: true });
		rmSync(join(bundleDir, 'package-lock.json'), { force: true });
	}
	writeLaunchers(bundleDir, isWindows);
	writeReadme(bundleDir, version, targetName, isWindows);

	// Ensure packaged launchers inside node_modules/codkit/bin keep executable mode on POSIX.
	const innerLauncher = join(bundleDir, 'node_modules', 'codkit', 'bin', 'codkit');
	if (existsSync(innerLauncher)) chmodSync(innerLauncher, 0o755);

	const archiveName = `${folderName}.${spec.archive}`;
	const archivePath = join(outDir, archiveName);
	createArchive(stagingParent, folderName, spec.archive, archivePath);
	rmSync(stagingParent, { recursive: true, force: true });
	process.stdout.write(`built ${archivePath}\n`);
}

function main() {
	const { selected, kitDir, outDir } = parseArgs(process.argv.slice(2));
	const manifestPath = join(kitDir, 'kit-manifest.json');
	if (!existsSync(manifestPath)) {
		throw new Error(`kit-manifest.json not found in ${kitDir}; run npm run kit first`);
	}
	const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
	mkdirSync(outDir, { recursive: true });
	for (const targetName of selected) {
		buildTarget(targetName, TARGETS[targetName], manifest, kitDir, outDir);
	}
}

main();
