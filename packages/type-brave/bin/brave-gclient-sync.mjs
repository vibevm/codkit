#!/usr/bin/env node
// Guarded two-solution gclient sync handshake for Brave-on-Chromium trees:
//   1. Refuse if `src`, `src/<braveDir>`, or any present initialized gitlink
//      child repo is dirty;
//   2. Ensure depot_tools auto-update is disabled;
//   3. Write deterministic two-solution `managed: False` `.gclient` beside `src`
//      covering both `src` and `src/<braveDir>` (so gclient never moves `brave`'s
//      HEAD or pulls unpinned commits);
//   4. Detach HEAD on `src` and every touched initialized `--detach-repo` child
//      (excluding `src/<braveDir>`, whose HEAD stays untouched by gclient);
//   5. Run `gclient sync --no-history --nohooks` + `gclient runhooks`;
//   6. Fail loudly if any `saved-by-gclient-*` branch exists in `src`,
//      `src/<braveDir>`, or any initialized child repository.

import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

function run(command, args, cwd, env = process.env) {
	const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', stdio: 'pipe', maxBuffer: 256 * 1024 * 1024 });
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

export function renderBraveGclientFile(srcName, braveDir = 'brave', customVars = {}) {
	const varsLines = Object.keys(customVars)
		.sort()
		.map((key) => `      ${JSON.stringify(key)}: ${JSON.stringify(customVars[key])},`);
	const braveSolutionName = `${srcName}/${braveDir}`;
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
		'  {',
		`    "name": ${JSON.stringify(braveSolutionName)},`,
		'    "url": "https://github.com/brave/brave-core.git",',
		'    "managed": False,',
		'    "custom_deps": {},',
		'    "custom_vars": {},',
		'  },',
		']',
		''
	].join('\n');
}

export function listGitlinkPaths(repoDir) {
	const result = run('git', ['ls-tree', '-r', '-z', 'HEAD'], repoDir);
	if (result.status !== 0) return [];
	const paths = [];
	for (const entry of result.stdout.split('\0')) {
		if (!entry.startsWith('160000 ')) continue;
		const tab = entry.indexOf('\t');
		if (tab > 0) paths.push(entry.slice(tab + 1));
	}
	return paths.sort();
}

export function isInitializedGitRepo(repoDir) {
	return existsSync(join(repoDir, '.git'));
}

export function assertCleanRepo(repoDir, ignoreSubmodules = false) {
	const args = ignoreSubmodules ? ['status', '--porcelain', '--ignore-submodules=all'] : ['status', '--porcelain'];
	const dirty = mustRun('git', args, repoDir).stdout.trim();
	if (dirty !== '') {
		throw new Error(`refusing gclient sync on dirty repository ${repoDir}; commit or discard changes first`);
	}
}

export function assertNoSavedByGclient(repoDir) {
	const branches = mustRun('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads/saved-by-gclient-*'], repoDir).stdout.trim();
	if (branches !== '') {
		throw new Error(`gclient created unexpected saved-by-gclient branch(es) in ${repoDir}:\n${branches}`);
	}
}

export function detachIfOnBranch(repoDir, ignoreSubmodules = false) {
	assertCleanRepo(repoDir, ignoreSubmodules);
	const branch = run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], repoDir);
	if (branch.status === 0 && branch.stdout.trim() !== '') {
		const head = mustRun('git', ['rev-parse', 'HEAD'], repoDir).stdout.trim();
		mustRun('git', ['checkout', '--quiet', '--detach', head], repoDir);
	}
}

function collectInitializedChildDirs(absTree, detachRepos, braveDir) {
	const rels = new Set([...listGitlinkPaths(absTree), ...detachRepos]);
	rels.delete(braveDir);
	const dirs = [];
	for (const rel of [...rels].sort()) {
		const normalized = rel.startsWith('//') ? rel.slice(2) : rel;
		if (normalized === '' || normalized === braveDir) continue;
		const childDir = resolve(absTree, ...normalized.split('/'));
		if (isInitializedGitRepo(childDir)) {
			dirs.push({ rel: normalized, dir: childDir });
		}
	}
	return dirs;
}

export function guardBraveReposBeforeSync(absTree, braveDir, detachRepos) {
	assertNoSavedByGclient(absTree);
	detachIfOnBranch(absTree, true);
	const braveAbs = resolve(absTree, ...braveDir.split('/'));
	if (isInitializedGitRepo(braveAbs)) {
		assertNoSavedByGclient(braveAbs);
		assertCleanRepo(braveAbs, true);
	}
	const detachSet = new Set(detachRepos.map((rel) => (rel.startsWith('//') ? rel.slice(2) : rel)));
	detachSet.delete(braveDir);
	for (const child of collectInitializedChildDirs(absTree, detachRepos, braveDir)) {
		assertNoSavedByGclient(child.dir);
		if (detachSet.has(child.rel)) {
			detachIfOnBranch(child.dir, true);
		} else {
			assertCleanRepo(child.dir, true);
		}
	}
}

export function checkBraveSavedByGclientAfterSync(absTree, braveDir, detachRepos) {
	assertNoSavedByGclient(absTree);
	const braveAbs = resolve(absTree, ...braveDir.split('/'));
	if (isInitializedGitRepo(braveAbs)) {
		assertNoSavedByGclient(braveAbs);
	}
	for (const child of collectInitializedChildDirs(absTree, detachRepos, braveDir)) {
		assertNoSavedByGclient(child.dir);
	}
}

function main(argv) {
	let treeDir = process.cwd();
	let braveDir = 'brave';
	let depotToolsDir = process.env.DEPOT_TOOLS_DIR ?? '';
	let customVarsJson = '{}';
	let extraArgsJson = '[]';
	const detachRepos = [];
	let dryRun = false;
	let checkOnly = false;

	for (let index = 0; index < argv.length; index += 1) {
		const token = argv[index];
		if (token === '--tree-dir') {
			treeDir = argv[++index] ?? treeDir;
		} else if (token === '--brave-dir') {
			braveDir = argv[++index] ?? braveDir;
		} else if (token === '--depot-tools') {
			depotToolsDir = argv[++index] ?? depotToolsDir;
		} else if (token === '--custom-vars-json') {
			customVarsJson = argv[++index] ?? customVarsJson;
		} else if (token === '--extra-args-json') {
			extraArgsJson = argv[++index] ?? extraArgsJson;
		} else if (token === '--detach-repo') {
			const repo = argv[++index];
			if (repo) detachRepos.push(repo.startsWith('//') ? repo.slice(2) : repo);
		} else if (token === '--dry-run') {
			dryRun = true;
		} else if (token === '--check-only') {
			checkOnly = true;
		}
	}

	const absTree = resolve(treeDir);
	const parentDir = dirname(absTree);
	const srcName = basename(absTree);
	const customVars = JSON.parse(customVarsJson);
	const extraArgs = JSON.parse(extraArgsJson);

	const pathSep = process.platform === 'win32' ? ';' : ':';
	const braveScriptDir = resolve(absTree, ...braveDir.split('/'), 'script');
	const env = {
		...process.env,
		DEPOT_TOOLS_UPDATE: '0',
		PYTHONPATH: process.env.PYTHONPATH ? `${braveScriptDir}${pathSep}${process.env.PYTHONPATH}` : braveScriptDir
	};
	if (depotToolsDir !== '') {
		const absDepot = resolve(depotToolsDir);
		if (!existsSync(absDepot)) {
			throw new Error(`depot_tools directory not found: ${absDepot}`);
		}
		env.PATH = `${absDepot}${pathSep}${env.PATH ?? ''}`;
	}

	if (dryRun) {
		process.stdout.write(renderBraveGclientFile(srcName, braveDir, customVars));
		return;
	}

	guardBraveReposBeforeSync(absTree, braveDir, detachRepos);
	if (checkOnly) {
		checkBraveSavedByGclientAfterSync(absTree, braveDir, detachRepos);
		process.stdout.write(`brave gclient pre/post checks ok for ${absTree}\n`);
		return;
	}

	writeFileSync(join(parentDir, '.gclient'), renderBraveGclientFile(srcName, braveDir, customVars), 'utf8');
	mustRun('gclient', ['sync', '--no-history', '--nohooks', ...extraArgs], parentDir, env);
	mustRun('gclient', ['runhooks'], parentDir, env);
	checkBraveSavedByGclientAfterSync(absTree, braveDir, detachRepos);
	process.stdout.write(`brave gclient sync complete for ${absTree}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main(process.argv.slice(2));
}
