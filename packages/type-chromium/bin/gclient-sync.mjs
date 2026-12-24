#!/usr/bin/env node
// Guarded gclient sync handshake for Chromium trees:
//   1. Refuse if tree is dirty;
//   2. Ensure depot_tools auto-update is disabled;
//   3. Write deterministic `.gclient` beside `src`;
//   4. Detach HEAD on `src` (and any `--detach-repo` paths) so gclient never rebases
//      a generated branch or creates silent `saved-by-gclient-*` branches;
//   5. Run `gclient sync` + `gclient runhooks`;
//   6. Fail loudly if any `saved-by-gclient-*` branch appeared.

import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

function run(command, args, cwd, env = process.env) {
	const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', stdio: 'pipe' });
	if (result.error) throw result.error;
	return result;
}

function mustRun(command, args, cwd, env = process.env) {
	const result = run(command, args, cwd, env);
	if (result.status !== 0) {
		throw new Error(`${command} ${args.join(' ')} exited ${result.status}:\n${result.stderr || result.stdout}`);
	}
	return result;
}

export function renderGclientFile(srcName, customVars = {}, solutions = null) {
	if (Array.isArray(solutions) && solutions.length > 0) {
		return `solutions = ${JSON.stringify(solutions, null, 2)}\n`;
	}
	const varsLines = Object.keys(customVars)
		.sort()
		.map((key) => `      ${JSON.stringify(key)}: ${JSON.stringify(customVars[key])},`);
	return [
		'solutions = [',
		'  {',
		`    "name": ${JSON.stringify(srcName)},`,
		'    "url": "https://chromium.googlesource.com/chromium/src.git",',
		'    "managed": False,',
		'    "custom_deps": {},',
		'    "custom_vars": {',
		...varsLines,
		'    },',
		'  },',
		']',
		''
	].join('\n');
}

function assertNoSavedByGclient(repoDir) {
	const branches = mustRun('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads/saved-by-gclient-*'], repoDir).stdout.trim();
	if (branches !== '') {
		throw new Error(`gclient created unexpected saved-by-gclient branch(es) in ${repoDir}:\n${branches}`);
	}
}

function detachIfOnBranch(repoDir) {
	const dirty = mustRun('git', ['status', '--porcelain'], repoDir).stdout.trim();
	if (dirty !== '') {
		throw new Error(`refusing gclient sync on dirty repository ${repoDir}; commit or discard changes first`);
	}
	const branch = run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], repoDir);
	if (branch.status === 0 && branch.stdout.trim() !== '') {
		const head = mustRun('git', ['rev-parse', 'HEAD'], repoDir).stdout.trim();
		mustRun('git', ['checkout', '--quiet', '--detach', head], repoDir);
	}
}

function main(argv) {
	let treeDir = process.cwd();
	let depotToolsDir = process.env.DEPOT_TOOLS_DIR ?? '';
	let customVarsJson = '{}';
	let extraArgsJson = '[]';
	const detachRepos = [];
	let dryRun = false;

	for (let index = 0; index < argv.length; index += 1) {
		const token = argv[index];
		if (token === '--tree-dir') {
			treeDir = argv[++index] ?? treeDir;
		} else if (token === '--depot-tools') {
			depotToolsDir = argv[++index] ?? depotToolsDir;
		} else if (token === '--custom-vars-json') {
			customVarsJson = argv[++index] ?? customVarsJson;
		} else if (token === '--extra-args-json') {
			extraArgsJson = argv[++index] ?? extraArgsJson;
		} else if (token === '--detach-repo') {
			const repo = argv[++index];
			if (repo) detachRepos.push(repo);
		} else if (token === '--dry-run') {
			dryRun = true;
		}
	}

	const absTree = resolve(treeDir);
	const parentDir = dirname(absTree);
	const srcName = basename(absTree);
	const customVars = JSON.parse(customVarsJson);
	const extraArgs = JSON.parse(extraArgsJson);

	const env = { ...process.env, DEPOT_TOOLS_UPDATE: '0' };
	if (depotToolsDir !== '') {
		const absDepot = resolve(depotToolsDir);
		if (!existsSync(absDepot)) {
			throw new Error(`depot_tools directory not found: ${absDepot}`);
		}
		env.PATH = `${absDepot}${process.platform === 'win32' ? ';' : ':'}${env.PATH ?? ''}`;
	}

	if (dryRun) {
		process.stdout.write(renderGclientFile(srcName, customVars));
		return;
	}

	detachIfOnBranch(absTree);
	for (const rel of detachRepos) {
		const childDir = resolve(absTree, rel);
		if (existsSync(childDir)) detachIfOnBranch(childDir);
	}

	writeFileSync(join(parentDir, '.gclient'), renderGclientFile(srcName, customVars), 'utf8');
	mustRun('gclient', ['sync', '--no-history', '--nohooks', ...extraArgs], parentDir, env);
	mustRun('gclient', ['runhooks'], parentDir, env);
	assertNoSavedByGclient(absTree);
	for (const rel of detachRepos) {
		const childDir = resolve(absTree, rel);
		if (existsSync(childDir)) assertNoSavedByGclient(childDir);
	}
	process.stdout.write(`gclient sync complete for ${absTree}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main(process.argv.slice(2));
}
