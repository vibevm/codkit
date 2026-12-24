/** @scope spec://codkit/modules/codkit/PROP-008#UPSTREAM-BASE-LAYER */
// Generic fork-over-fork upstream-base materializer and read-only inspector.
// Builds deterministic per-file commits via `git fast-import` (zero `Change-Id:`,
// zero third-party toolchains) and caches them under `codkit/upstream-base/<key>`.

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { ProjectType, UpstreamBaseContext, UpstreamBasePlan, UpstreamBaseRepoSpec } from '@codkit/type-api';
import { encodeUtf8 } from './bytes.ts';
import { writeContainedFileAtomic } from './containedFile.ts';
import { writeHistory } from './gitHistory.ts';
import type { HistoryChange, HistoryCommit } from './gitHistory.ts';
import { gitOk, runGit, runGitBytes } from './gitx.ts';
import { ckError } from './messages.ts';
import { repoRelPath, ROOT_REPO } from './subrepoMap.ts';
import { resolveChildPinSha, resolveGitDir, tryResolveChildPinSha } from './subrepoPin.ts';
import { gitDirOf, revParse } from './treeCache.ts';
import { applyPatchesInScratchDir, validateUpstreamBasePlan } from './upstreamBaseApply.ts';

export { validateUpstreamBasePlan } from './upstreamBaseApply.ts';

export const UPSTREAM_BASE_STAMP_VERSION = 1;
export const UPSTREAM_BASE_BRANCH_PREFIX = 'codkit/upstream-base/';
const UPSTREAM_BASE_STAMP_FILE = 'codkit/upstream-base.json';
const SHA40_RE = /^[0-9a-f]{40}$/;

const upstreamBaseStampSchema = z
	.object({
		codkitUpstreamBase: z.literal(UPSTREAM_BASE_STAMP_VERSION),
		baseKey: z.string().min(1),
		rawPinSha: z.string().regex(SHA40_RE),
		layerPin: z.string().min(1),
		planDigest: z.string().min(1),
		rootTip: z.string().regex(SHA40_RE),
		childTips: z.record(z.string(), z.string().regex(SHA40_RE))
	})
	.strict();

export type UpstreamBaseStamp = z.infer<typeof upstreamBaseStampSchema>;

export type UpstreamBaseState = {
	readonly active: boolean;
	readonly fresh: boolean;
	readonly baseKey: string | null;
	readonly rootTip: string | null;
	readonly childTips: ReadonlyMap<string, string>;
	readonly touchedChildRepos: readonly string[];
	readonly externalRepos: ReadonlySet<string>;
	readonly externalPins: ReadonlyMap<string, string>;
	readonly planDigest: string | null;
	readonly warnings: readonly string[];
	readonly plan: UpstreamBasePlan | null;
};

export type EnsureUpstreamBaseResult = UpstreamBaseState & {
	readonly rebuilt: boolean;
};

const INACTIVE_STATE: UpstreamBaseState = {
	active: false,
	fresh: true,
	baseKey: null,
	rootTip: null,
	childTips: new Map(),
	touchedChildRepos: [],
	externalRepos: new Set(),
	externalPins: new Map(),
	planDigest: null,
	warnings: [],
	plan: null
};

/** Create an isolated read-only Git context for `UpstreamBaseArea` methods. */
export function createUpstreamBaseContext(treeDir: string, rawPinSha: string): UpstreamBaseContext {
	return {
		treeDir,
		rawPinSha,
		readGitFile: (repoDir, ref, path) => readGitBlobBytes(repoDir, ref, path),
		readGitFiles: (repoDir, ref, paths) => readGitBlobBytesBatch(repoDir, ref, paths),
		listGitTree: (repoDir, ref, prefix) => listGitTreePaths(repoDir, ref, prefix)
	};
}

export function readGitBlobBytes(repoDir: string, ref: string, path: string): Uint8Array | null {
	const result = runGitBytes({ args: ['cat-file', 'blob', `${ref}:${path}`], cwd: repoDir });
	return result.status === 0 ? result.stdout : null;
}

const CAT_FILE_BATCH_CHUNK = 500;
const CAT_FILE_BATCH_BUFFER = 256 * 1024 * 1024;

export function readGitBlobBytesBatch(repoDir: string, ref: string, paths: readonly string[]): ReadonlyMap<string, Uint8Array> {
	const unique = [...new Set(paths)].filter((entry) => entry !== '' && !entry.includes('\n') && !entry.includes('\0'));
	const blobs = new Map<string, Uint8Array>();
	for (let index = 0; index < unique.length; index += CAT_FILE_BATCH_CHUNK) {
		const chunk = unique.slice(index, index + CAT_FILE_BATCH_CHUNK);
		const input = `${chunk.map((entry) => `${ref}:${entry}`).join('\n')}\n`;
		const result = runGitBytes({ args: ['cat-file', '--batch'], cwd: repoDir, input, maxBuffer: CAT_FILE_BATCH_BUFFER });
		if (result.status !== 0) {
			for (const entry of chunk) {
				const single = readGitBlobBytes(repoDir, ref, entry);
				if (single !== null) blobs.set(entry, single);
			}
			continue;
		}
		const out = Buffer.from(result.stdout.buffer, result.stdout.byteOffset, result.stdout.byteLength);
		let at = 0;
		for (const entry of chunk) {
			if (at >= out.length) break;
			const eol = out.indexOf(0x0a, at);
			if (eol === -1) break;
			const header = out.toString('utf8', at, eol);
			if (header.endsWith(' missing')) {
				at = eol + 1;
				continue;
			}
			const parts = header.split(' ');
			const size = Number.parseInt(parts[2] ?? '', 10);
			if (parts[1] !== 'blob' || !Number.isInteger(size) || size < 0) {
				at = eol + 1;
				continue;
			}
			blobs.set(entry, new Uint8Array(out.subarray(eol + 1, eol + 1 + size)));
			at = eol + 1 + size + 1;
		}
	}
	return blobs;
}

export function gitPathExistsAtRef(repoDir: string, ref: string, path: string): boolean {
	return runGit({ args: ['cat-file', '-e', `${ref}:${path}`], cwd: repoDir }).status === 0;
}

export function listGitTreePaths(repoDir: string, ref: string, prefix?: string): readonly string[] {
	const args = ['ls-tree', '-r', '--name-only', '-z', ref, ...(prefix === undefined || prefix === '' ? [] : ['--', prefix])];
	const result = runGit({ args, cwd: repoDir });
	if (result.status !== 0) return [];
	return result.stdout
		.split('\0')
		.filter((entry) => entry !== '')
		.sort((left, right) => Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8')));
}

/** Read-only inspection of upstream-base state without mutating any ref, object, or stamp. */
export function readUpstreamBaseContext(treeDir: string, rawPinSha: string, type: ProjectType): UpstreamBaseState {
	if (type.upstreamBase === undefined) return INACTIVE_STATE;
	const ctx = createUpstreamBaseContext(treeDir, rawPinSha);
	const plan = type.upstreamBase.plan(ctx);
	validateUpstreamBasePlan(plan);

	const externalRepos = new Set<string>(plan.externalRepos.map((entry) => entry.repo));
	const externalPins = new Map<string, string>(plan.externalRepos.map((entry) => [entry.repo, entry.pinSha]));
	const touchedChildRepos = plan.repos
		.map((spec) => spec.repo)
		.filter((repo) => repo !== ROOT_REPO && !externalRepos.has(repo))
		.sort((left, right) => Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8')));

	const stamp = readUpstreamBaseStamp(treeDir);
	const refName = `refs/heads/${UPSTREAM_BASE_BRANCH_PREFIX}${plan.baseKey}`;
	const liveRootTip = revParse(treeDir, refName);
	let fresh =
		stamp !== null &&
		stamp.baseKey === plan.baseKey &&
		stamp.rawPinSha === rawPinSha &&
		stamp.planDigest === plan.planDigest &&
		liveRootTip !== null &&
		liveRootTip === stamp.rootTip;

	const childTips = new Map<string, string>();
	if (fresh && stamp !== null) {
		for (const repo of touchedChildRepos) {
			const recorded = stamp.childTips[repo];
			const childDir = join(treeDir, ...repoRelPath(repo).split('/'));
			const liveChild = resolveGitDir(childDir) === null ? null : revParse(childDir, refName);
			if (recorded === undefined || liveChild === null || liveChild !== recorded) {
				fresh = false;
				break;
			}
			childTips.set(repo, recorded);
		}
	}

	return {
		active: true,
		fresh,
		baseKey: plan.baseKey,
		rootTip: fresh ? liveRootTip : null,
		childTips: fresh ? childTips : new Map(),
		touchedChildRepos,
		externalRepos,
		externalPins,
		planDigest: plan.planDigest,
		warnings: plan.warnings,
		plan
	};
}

/**
 * Materialize or reuse `refs/heads/codkit/upstream-base/<baseKey>` in `treeDir`
 * and every touched child repository, streaming one deterministic commit per
 * patch file plus explicit file rewrites (zero `Change-Id:`, zero Node toolchain).
 */
export function ensureUpstreamBase(options: {
	readonly treeDir: string;
	readonly rawPinSha: string;
	readonly type: ProjectType;
	readonly writeStamp?: boolean;
	readonly onWarn?: (text: string) => void;
}): EnsureUpstreamBaseResult {
	const current = readUpstreamBaseContext(options.treeDir, options.rawPinSha, options.type);
	if (!current.active || current.plan === null) {
		return { ...current, rebuilt: false };
	}
	if (current.fresh && current.rootTip !== null) {
		return { ...current, rebuilt: false };
	}

	const plan = current.plan;
	const refName = `refs/heads/${UPSTREAM_BASE_BRANCH_PREFIX}${plan.baseKey}`;
	const dateIso = commitDateIso(options.treeDir, options.rawPinSha);
	const childSpecs = [...plan.repos]
		.filter((spec) => spec.repo !== ROOT_REPO && !current.externalRepos.has(spec.repo))
		.sort((left, right) => {
			const depthDiff = right.repo.split('/').length - left.repo.split('/').length;
			return depthDiff !== 0 ? depthDiff : Buffer.from(left.repo, 'utf8').compare(Buffer.from(right.repo, 'utf8'));
		});
	const rootSpec = plan.repos.find((spec) => spec.repo === ROOT_REPO);

	const builtChildTips = new Map<string, string>();
	for (const spec of childSpecs) {
		const rel = repoRelPath(spec.repo);
		const childDir = join(options.treeDir, ...rel.split('/'));
		if (resolveGitDir(childDir) === null) {
			throw ckError(
				'NOT-A-REPO',
				`upstream base requires sub-repository ${spec.repo}, which is not hydrated at ${childDir}`,
				'run the gclient sync helper before codkit load'
			);
		}
		const childRawPin = resolveChildPinSha(options.treeDir, options.rawPinSha, rel);
		const childTip = buildRepoBaseBranch({
			repoDir: childDir,
			rawPinSha: childRawPin,
			spec,
			plan,
			dateIso,
			refName
		});
		builtChildTips.set(spec.repo, childTip);
	}

	const gitlinkChanges: HistoryChange[] = [];
	const gitlinkTrailers: string[] = [];
	for (const [repo, tip] of [...builtChildTips.entries()].sort((a, b) => Buffer.from(a[0]).compare(Buffer.from(b[0])))) {
		const rel = repoRelPath(repo);
		if (rel.includes('/') && !hasDirectGitlink(options.treeDir, options.rawPinSha, rel)) {
			// Skip direct staging when nested inside an intermediate gitlink parent.
			continue;
		}
		gitlinkChanges.push({ path: rel, mode: '160000', oid: tip });
		gitlinkTrailers.push(`Codkit-Upstream-Subrepo: ${repo}@${tip}`);
	}

	const rootTip = buildRepoBaseBranch({
		repoDir: options.treeDir,
		rawPinSha: options.rawPinSha,
		spec: rootSpec ?? { repo: ROOT_REPO, patches: [] },
		plan,
		dateIso,
		refName,
		trailingCommit:
			gitlinkChanges.length === 0
				? undefined
				: {
						message: [
							`${plan.layerName}: update subrepo gitlinks`,
							'',
							...gitlinkTrailers,
							`Codkit-Upstream-Base-Pin: ${plan.layerPin}`
						].join('\n'),
						changes: gitlinkChanges
					}
	});

	if (options.writeStamp !== false) {
		writeUpstreamBaseStamp(
			options.treeDir,
			{
				codkitUpstreamBase: UPSTREAM_BASE_STAMP_VERSION,
				baseKey: plan.baseKey,
				rawPinSha: options.rawPinSha,
				layerPin: plan.layerPin,
				planDigest: plan.planDigest,
				rootTip,
				childTips: Object.fromEntries([...builtChildTips.entries()].sort((a, b) => Buffer.from(a[0]).compare(Buffer.from(b[0]))))
			},
			options.onWarn
		);
	}

	return {
		...current,
		fresh: true,
		rootTip,
		childTips: builtChildTips,
		rebuilt: true
	};
}

/**
 * Read-only effective base blob reader: uses live `codkit/upstream-base` when
 * fresh, otherwise evaluates just `(repo, innerPath)` in a fenced scratch dir
 * without writing any ref, object, or stamp in the repository.
 */
export function readUpstreamBaseBlob(options: {
	readonly treeDir: string;
	readonly rawPinSha: string;
	readonly type: ProjectType;
	readonly repo: string;
	readonly innerPath: string;
	readonly state?: UpstreamBaseState;
}): Uint8Array | null {
	const state = options.state ?? readUpstreamBaseContext(options.treeDir, options.rawPinSha, options.type);
	const isRoot = options.repo === ROOT_REPO;
	const repoDir = isRoot ? options.treeDir : join(options.treeDir, ...repoRelPath(options.repo).split('/'));
	if (!state.active || state.plan === null) {
		const pin = isRoot ? options.rawPinSha : tryResolveChildPinSha(options.treeDir, options.rawPinSha, repoRelPath(options.repo));
		return pin === null ? null : readGitBlobBytes(repoDir, pin, options.innerPath);
	}
	if (state.externalRepos.has(options.repo)) {
		const extPin = state.externalPins.get(options.repo);
		return extPin === undefined ? null : readGitBlobBytes(repoDir, extPin, options.innerPath);
	}
	if (state.fresh) {
		const tip = isRoot ? state.rootTip : (state.childTips.get(options.repo) ?? null);
		if (tip !== null) {
			return readGitBlobBytes(repoDir, tip, options.innerPath);
		}
	}
	const rawPin = isRoot ? options.rawPinSha : tryResolveChildPinSha(options.treeDir, options.rawPinSha, repoRelPath(options.repo));
	if (rawPin === null) return null;
	const spec = state.plan.repos.find((entry) => entry.repo === options.repo);
	if (spec === undefined) return readGitBlobBytes(repoDir, rawPin, options.innerPath);

	for (const batch of [...(spec.fileBatches ?? [])].reverse()) {
		const found = batch.files.find((entry) => entry.targetPath === options.innerPath);
		if (found !== undefined) return found.bytes;
	}

	const rewrite = [...(spec.fileRewrites ?? [])].reverse().find((entry) => entry.targetPath === options.innerPath);
	if (rewrite !== undefined) return rewrite.bytes;

	const patch = spec.patches.find((entry) => entry.targetPath === options.innerPath);
	if (patch === undefined) return readGitBlobBytes(repoDir, rawPin, options.innerPath);

	const applied = applyPatchesInScratchDir(repoDir, rawPin, [patch]);
	const change = applied[0];
	if (change === undefined || 'remove' in change) return null;
	return 'bytes' in change ? change.bytes : null;
}

/** Optional CI cross-check: assert the generated upstream-base tree matches an expected tree SHA. */
export function verifyUpstreamBaseTree(repoDir: string, branchRef: string, expectedTreeSha: string): boolean {
	const res = runGit({ args: ['rev-parse', '--verify', `${branchRef}^{tree}`], cwd: repoDir });
	return res.status === 0 && res.stdout.trim() === expectedTreeSha;
}

/** Combine `childTips` + `externalPins` into one effective child-base map (`"//repo" -> sha`). */
export function effectiveChildPinMap(state: UpstreamBaseState): ReadonlyMap<string, string> {
	const merged = new Map<string, string>();
	for (const [repo, sha] of state.externalPins.entries()) merged.set(repo, sha);
	for (const [repo, sha] of state.childTips.entries()) merged.set(repo, sha);
	return merged;
}

export type EffectivePinContext = {
	readonly rawPinSha: string;
	readonly effectiveRootPin: string;
	readonly effectiveChildPins: ReadonlyMap<string, string>;
	readonly externalRepos: ReadonlySet<string>;
	readonly extraChildRepos: readonly string[];
	readonly state: UpstreamBaseState;
};

/** Read-only resolution of effective root/child base pins for single- and two-layer types. */
export function resolveEffectivePinContext(treeDir: string, rawPinSha: string, type: ProjectType): EffectivePinContext {
	const state = readUpstreamBaseContext(treeDir, rawPinSha, type);
	return {
		rawPinSha,
		effectiveRootPin: state.active && state.rootTip !== null ? state.rootTip : rawPinSha,
		effectiveChildPins: effectiveChildPinMap(state),
		externalRepos: state.externalRepos,
		extraChildRepos: [...state.touchedChildRepos, ...state.externalRepos],
		state
	};
}

function buildRepoBaseBranch(options: {
	readonly repoDir: string;
	readonly rawPinSha: string;
	readonly spec: UpstreamBaseRepoSpec;
	readonly plan: UpstreamBasePlan;
	readonly dateIso: string;
	readonly refName: string;
	readonly trailingCommit?: HistoryCommit | undefined;
}): string {
	const commits: HistoryCommit[] = [];
	if (options.spec.patches.length > 0) {
		const applied = applyPatchesInScratchDir(options.repoDir, options.rawPinSha, options.spec.patches);
		for (let i = 0; i < options.spec.patches.length; i += 1) {
			const patch = options.spec.patches[i];
			const change = applied[i];
			if (patch === undefined || change === undefined) continue;
			commits.push({
				message: [
					`${options.plan.layerName}: ${patch.targetPath}`,
					'',
					`Codkit-Upstream-Layer: ${patch.id}`,
					`Codkit-Upstream-Base-Pin: ${options.plan.layerPin}`
				].join('\n'),
				changes: [change]
			});
		}
	}
	for (const rewrite of options.spec.fileRewrites ?? []) {
		commits.push({
			message: [
				`${options.plan.layerName}: ${rewrite.targetPath}`,
				'',
				`Codkit-Upstream-Layer: ${rewrite.id}`,
				`Codkit-Upstream-Base-Pin: ${options.plan.layerPin}`
			].join('\n'),
			changes: [{ path: rewrite.targetPath, mode: rewrite.mode ?? '100644', bytes: rewrite.bytes }]
		});
	}
	for (const batch of options.spec.fileBatches ?? []) {
		if (batch.files.length === 0) continue;
		commits.push({
			message: [
				`${options.plan.layerName}: ${batch.subject}`,
				'',
				`Codkit-Upstream-Layer: ${batch.id}`,
				`Codkit-Upstream-Base-Pin: ${options.plan.layerPin}`
			].join('\n'),
			changes: batch.files.map((entry) => ({ path: entry.targetPath, mode: entry.mode ?? '100644', bytes: entry.bytes }))
		});
	}
	if (options.trailingCommit !== undefined) {
		commits.push(options.trailingCommit);
	}
	const tip =
		commits.length === 0
			? options.rawPinSha
			: (writeHistory({
					treeDir: options.repoDir,
					parent: options.rawPinSha,
					dateIso: options.dateIso,
					authorName: options.plan.authorName,
					authorEmail: options.plan.authorEmail,
					commits
				}).at(-1) ?? options.rawPinSha);
	gitOk(
		{ args: ['update-ref', options.refName, tip], cwd: options.repoDir },
		{ code: 'ARTIFACT-BROKEN', message: `cannot update upstream base ref ${options.refName} in ${options.repoDir}` }
	);
	return tip;
}

function hasDirectGitlink(treeDir: string, pinSha: string, rel: string): boolean {
	const listed = runGit({ args: ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', pinSha, '--', rel], cwd: treeDir });
	return listed.status === 0 && listed.stdout.startsWith('160000 commit ');
}

function commitDateIso(repoDir: string, sha: string): string {
	return gitOk(
		{ args: ['show', '-s', '--format=%cI', sha], cwd: repoDir },
		{ code: 'PIN-UNREACHABLE', message: `cannot read commit date of ${sha}` }
	).stdout.trim();
}

export function readUpstreamBaseStamp(treeDir: string): UpstreamBaseStamp | null {
	const gitDir = gitDirOf(treeDir);
	if (gitDir === null) return null;
	const path = join(gitDir, ...UPSTREAM_BASE_STAMP_FILE.split('/'));
	if (!existsSync(path)) return null;
	try {
		const parsed = upstreamBaseStampSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

function writeUpstreamBaseStamp(treeDir: string, stamp: UpstreamBaseStamp, onWarn?: (text: string) => void): void {
	const gitDir = gitDirOf(treeDir);
	if (gitDir === null) return;
	const path = join(gitDir, ...UPSTREAM_BASE_STAMP_FILE.split('/'));
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeContainedFileAtomic(gitDir, UPSTREAM_BASE_STAMP_FILE, {
			bytes: encodeUtf8(`${JSON.stringify(stamp, null, 2)}\n`),
			what: path
		});
	} catch (error) {
		onWarn?.(`cannot write upstream-base stamp ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}
