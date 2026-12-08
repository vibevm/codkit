#!/usr/bin/env node

// Copies one or all published GitHub Releases (metadata + assets) of vibevm/codkit
// to GitVerse (https://gitverse.ru/vibevm/codkit) via the GitVerse Public API.
//
// Usage:
//   node tools/sync-release-gitverse.mjs <tag> [--replace]
//   node tools/sync-release-gitverse.mjs --all [--replace]
//   node tools/sync-release-gitverse.mjs --check [<tag>]
//
// Token resolution for GitVerse (never printed):
//   1. VIBEVM_PUBLISH_TOKEN_GITVERSE
//   2. ${VIBE_SETTINGS:-~/.vibe}/gitverse.publish.token

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_OWNER = 'vibevm';
const DEFAULT_REPO = 'codkit';
const GITVERSE_API = 'https://api.gitverse.ru';
const GITHUB_API = 'https://api.github.com';
const GITVERSE_ACCEPT = 'application/vnd.gitverse.object+json;version=1';

function usage() {
	process.stderr.write(
		'usage:\n' +
			'  node tools/sync-release-gitverse.mjs <tag> [--replace]\n' +
			'  node tools/sync-release-gitverse.mjs --all [--replace]\n' +
			'  node tools/sync-release-gitverse.mjs --check [<tag>]\n'
	);
	process.exit(2);
}

function parseArgs(argv) {
	let all = false;
	let check = false;
	let replace = false;
	let tag = null;
	let owner = DEFAULT_OWNER;
	let repo = DEFAULT_REPO;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--all') all = true;
		else if (arg === '--check') check = true;
		else if (arg === '--replace') replace = true;
		else if (arg === '--owner' && i + 1 < argv.length) owner = argv[++i];
		else if (arg === '--repo' && i + 1 < argv.length) repo = argv[++i];
		else if (arg === '--help' || arg === '-h') usage();
		else if (!arg.startsWith('-') && tag === null) tag = arg;
		else usage();
	}
	if (all && tag !== null) usage();
	if (!all && !check && tag === null) usage();
	return { all: all || (check && tag === null), check, replace, tag, owner, repo };
}

function vibeSettingsDir() {
	const fromEnv = process.env.VIBE_SETTINGS?.trim();
	return fromEnv ? fromEnv : join(homedir(), '.vibe');
}

function readToken(envName, fileName, required) {
	const fromEnv = process.env[envName]?.trim();
	if (fromEnv) return fromEnv;
	const tokenFile = join(vibeSettingsDir(), fileName);
	if (existsSync(tokenFile)) {
		const value = readFileSync(tokenFile, 'utf8').trim();
		if (value) return value;
	}
	if (required) {
		throw new Error(`missing token: set ${envName} or provide ${tokenFile}`);
	}
	return null;
}

async function githubJson(path, githubToken) {
	const headers = {
		Accept: 'application/vnd.github+json',
		'User-Agent': 'codkit-release-sync'
	};
	if (githubToken) headers.Authorization = `Bearer ${githubToken}`;
	const response = await fetch(`${GITHUB_API}${path}`, { headers });
	if (!response.ok) {
		throw new Error(`GitHub GET ${path} failed (${response.status}): ${await response.text()}`);
	}
	return response.json();
}

async function gitverseRequest(method, path, token, options = {}) {
	const headers = {
		Authorization: `Bearer ${token}`,
		Accept: GITVERSE_ACCEPT,
		'User-Agent': 'codkit-release-sync',
		...(options.headers ?? {})
	};
	const response = await fetch(`${GITVERSE_API}${path}`, {
		method,
		headers,
		...(options.body === undefined ? {} : { body: options.body })
	});
	const text = await response.text();
	let json = null;
	try {
		json = text ? JSON.parse(text) : null;
	} catch {
		json = null;
	}
	return { ok: response.ok, status: response.status, text, json };
}

async function listGitverseReleases(owner, repo, token) {
	const res = await gitverseRequest('GET', `/repos/${owner}/${repo}/releases?page=1&per_page=100`, token);
	if (res.status === 404) {
		// GitVerse returns HTTP 404 REPO_NOT_FOUND with x-total-count: 0 when a repository has no releases yet.
		return [];
	}
	if (!res.ok || !Array.isArray(res.json)) {
		throw new Error(`GitVerse list releases failed (${res.status}): ${res.text.slice(0, 300)}`);
	}
	return res.json;
}

async function getGitverseReleaseByTag(owner, repo, tag, token) {
	const res = await gitverseRequest('GET', `/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`, token);
	if (res.status === 404) return null;
	if (!res.ok) throw new Error(`GitVerse GET release ${tag} failed (${res.status}): ${res.text.slice(0, 300)}`);
	return res.json;
}

async function listGitverseAssets(owner, repo, releaseId, token) {
	const res = await gitverseRequest('GET', `/repos/${owner}/${repo}/releases/${releaseId}/assets?page=1&per_page=100`, token);
	if (res.status === 404) return [];
	if (!res.ok || !Array.isArray(res.json)) {
		throw new Error(`GitVerse list assets for release ${releaseId} failed (${res.status}): ${res.text.slice(0, 300)}`);
	}
	return res.json;
}

async function createGitverseRelease(owner, repo, ghRelease, token) {
	const payload = {
		tag_name: ghRelease.tag_name,
		name: ghRelease.name || ghRelease.tag_name,
		body: ghRelease.body || '',
		draft: Boolean(ghRelease.draft),
		prerelease: Boolean(ghRelease.prerelease)
	};
	const res = await gitverseRequest('POST', `/repos/${owner}/${repo}/releases`, token, {
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(payload)
	});
	if (!res.ok || !res.json?.id) {
		throw new Error(`GitVerse create release ${ghRelease.tag_name} failed (${res.status}): ${res.text.slice(0, 400)}`);
	}
	return res.json;
}

async function deleteGitverseAsset(owner, repo, releaseId, assetId, token) {
	const res = await gitverseRequest('DELETE', `/repos/${owner}/${repo}/releases/${releaseId}/assets/${assetId}`, token);
	if (!res.ok && res.status !== 404) {
		throw new Error(`GitVerse delete asset ${assetId} failed (${res.status}): ${res.text.slice(0, 300)}`);
	}
}

async function uploadGitverseAsset(owner, repo, releaseId, assetName, bytes, token) {
	const attempt = async (uploadName) => {
		const form = new FormData();
		form.append('attachment', new Blob([bytes]), uploadName);
		return gitverseRequest('POST', `/repos/${owner}/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(uploadName)}`, token, {
			body: form
		});
	};
	let res = await attempt(assetName);
	if (!res.ok && (res.status === 400 || res.status === 422) && !assetName.endsWith('.txt')) {
		// GitVerse restricts allowed asset extensions (rejecting .json with 400 and extensionless files with 422);
		// fall back to `<name>.txt` while preserving exact file bytes.
		const fallbackName = `${assetName}.txt`;
		res = await attempt(fallbackName);
		if (res.ok) {
			return { uploadedName: fallbackName, fallback: true };
		}
	}
	if (!res.ok) {
		throw new Error(`GitVerse upload asset ${assetName} failed (${res.status}): ${res.text.slice(0, 400)}`);
	}
	return { uploadedName: assetName, fallback: false };
}

async function downloadAsset(url, githubToken) {
	const headers = { 'User-Agent': 'codkit-release-sync' };
	if (githubToken) headers.Authorization = `Bearer ${githubToken}`;
	const response = await fetch(url, { headers, redirect: 'follow' });
	if (!response.ok) {
		throw new Error(`download ${url} failed (${response.status})`);
	}
	return new Uint8Array(await response.arrayBuffer());
}

function parseSha256Sums(text) {
	const expected = new Map();
	for (const line of text.split(/\r?\n/)) {
		const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
		if (match) expected.set(match[2].trim(), match[1].toLowerCase());
	}
	return expected;
}

async function syncOneRelease(owner, repo, ghRelease, gvToken, ghToken, options) {
	const tag = ghRelease.tag_name;
	const ghAssets = ghRelease.assets ?? [];
	const existing = await getGitverseReleaseByTag(owner, repo, tag, gvToken);

	if (options.check) {
		if (!existing) {
			console.log(`MISSING  ${tag}: exists on GitHub (${ghAssets.length} asset(s)), absent on GitVerse`);
			return false;
		}
		const gvAssets = await listGitverseAssets(owner, repo, existing.id, gvToken);
		const gvNames = new Map(gvAssets.map((a) => [a.name, a.size]));
		const missing = ghAssets.filter((a) => !gvNames.has(a.name) && !gvNames.has(`${a.name}.txt`));
		if (missing.length > 0) {
			console.log(`PARTIAL  ${tag}: missing ${missing.length}/${ghAssets.length} asset(s) on GitVerse: ${missing.map((a) => a.name).join(', ')}`);
			return false;
		}
		console.log(`SYNC     ${tag}: ${gvAssets.length} asset(s) present on GitVerse`);
		return true;
	}

	const release = existing ?? (await createGitverseRelease(owner, repo, ghRelease, gvToken));
	console.log(`${existing ? 'EXISTS  ' : 'CREATED '} GitVerse release ${tag} (id ${release.id})`);

	const gvAssets = await listGitverseAssets(owner, repo, release.id, gvToken);
	const byName = new Map(gvAssets.map((a) => [a.name, a]));

	const scratch = mkdtempSync(join(tmpdir(), `codkit-sync-${tag}-`));
	try {
		// Download SHA256SUMS first when present so every downloaded asset is verified before upload.
		let expectedHashes = new Map();
		const sumsAsset = ghAssets.find((a) => a.name === 'SHA256SUMS');
		if (sumsAsset) {
			const sumsBytes = await downloadAsset(sumsAsset.browser_download_url, ghToken);
			writeFileSync(join(scratch, sumsAsset.name), sumsBytes);
			expectedHashes = parseSha256Sums(Buffer.from(sumsBytes).toString('utf8'));
		}

		for (const asset of ghAssets) {
			const existingAsset = byName.get(asset.name) ?? byName.get(`${asset.name}.txt`);
			if (existingAsset && !options.replace && existingAsset.size === asset.size) {
				console.log(`  SKIP    ${existingAsset.name} (${asset.size} bytes, already on GitVerse)`);
				continue;
			}
			if (existingAsset) {
				await deleteGitverseAsset(owner, repo, release.id, existingAsset.id, gvToken);
			}
			const cachedPath = join(scratch, asset.name);
			const bytes = existsSync(cachedPath) ? new Uint8Array(readFileSync(cachedPath)) : await downloadAsset(asset.browser_download_url, ghToken);
			const expected = expectedHashes.get(asset.name);
			if (expected) {
				const actual = createHash('sha256').update(bytes).digest('hex');
				if (actual !== expected) {
					throw new Error(`sha256 mismatch for ${asset.name}: expected ${expected}, got ${actual}`);
				}
			}
			const { uploadedName, fallback } = await uploadGitverseAsset(owner, repo, release.id, asset.name, bytes, gvToken);
			console.log(`  UPLOAD  ${uploadedName} (${bytes.length} bytes${fallback ? `, renamed from ${asset.name}` : ''})`);
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	return true;
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const gvToken = readToken('VIBEVM_PUBLISH_TOKEN_GITVERSE', 'gitverse.publish.token', true);
	const ghToken = readToken('VIBEVM_PUBLISH_TOKEN_GITHUB', 'github.publish.token', false);

	const ghReleases = args.all
		? await githubJson(`/repos/${args.owner}/${args.repo}/releases?per_page=100`, ghToken)
		: [await githubJson(`/repos/${args.owner}/${args.repo}/releases/tags/${encodeURIComponent(args.tag)}`, ghToken)];

	// Sync oldest first so GitVerse "Latest" ends up on the newest release.
	const ordered = [...ghReleases].reverse();
	let allSynced = true;
	for (const ghRelease of ordered) {
		const ok = await syncOneRelease(args.owner, args.repo, ghRelease, gvToken, ghToken, args);
		if (!ok) allSynced = false;
	}
	if (args.check) {
		const existingGv = await listGitverseReleases(args.owner, args.repo, gvToken);
		console.log(`summary: GitHub=${ordered.length}, GitVerse=${existingGv.length}`);
		process.exitCode = allSynced ? 0 : 1;
	}
}

main().catch((error) => {
	process.stderr.write(`sync-release-gitverse: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
});
