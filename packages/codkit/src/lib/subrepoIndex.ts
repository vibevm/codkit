/** @scope spec://codkit/modules/codkit/PROP-006#SUBREPO-INDEX */
// Controlled progressive sub-repository indexer for dormant DEPS children.
//
// Disposable cache at `.codkit/cache/subrepo-index.json` (never committed,
// safely deletable to rebuild). Runs strictly synchronously/bounded inside CLI
// invocations with zero background daemon:
//   - Tier 1 (pure-FS, ~3-5 ms): resolves `.git` (dir or linked pointer file),
//     reads `HEAD` (loose or packed) and stats `index` `(mtimeMs, size)`.
//     Detects changed cached repos and cold-start moved HEADs (`HEAD !== gitlinkSha`).
//   - Tier 2 (bounded progressive sweep, <= 200 ms default): scans priority and
//     round-robin dormant children via `git status --porcelain`, persisting
//     cursor and coverage.
//   - Barrier (`deep: true`): sweeps 100% of present dormant children for
//     `codkit status --deep` and `codkit ci`.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { porcelainZEntries } from './driftGuard.ts';
import { treeId } from './fingerprint.ts';
import { runGit } from './gitx.ts';
import { normalizePatchedRepos, repoRelPath, ROOT_REPO } from './subrepoMap.ts';
import { listGitlinkChildren, readGitHeadSha, resolveGitDir } from './subrepoPin.ts';

export const SUBREPO_INDEX_SCHEMA_VERSION = 1;
export const SUBREPO_INDEX_PATH = '.codkit/cache/subrepo-index.json';
export const DEFAULT_SUBREPO_SWEEP_BUDGET_MS = 200;

const entrySchema = z.object({
	headSha: z.string().nullable(),
	indexMtimeMs: z.number().nullable(),
	indexSize: z.number().nullable(),
	scannedAt: z.string().min(1),
	dirtyPaths: z.array(z.string())
});

const treeIndexSchema = z.object({
	cursor: z.number().int().min(0),
	lastFullSweepAt: z.string().nullable(),
	repos: z.record(z.string(), entrySchema)
});

const subrepoIndexSchema = z.object({
	codkitSubrepoIndex: z.literal(SUBREPO_INDEX_SCHEMA_VERSION),
	trees: z.record(z.string(), treeIndexSchema)
});

export type SubrepoIndexEntry = z.infer<typeof entrySchema>;
export type SubrepoTreeIndex = z.infer<typeof treeIndexSchema>;
export type SubrepoIndexFile = z.infer<typeof subrepoIndexSchema>;

export type SubrepoIndexReport = {
	readonly active: boolean;
	readonly total: number;
	readonly scannedThisRun: number;
	readonly coveredThisRun: number;
	readonly fullSweep: boolean;
	readonly lastFullSweepAt: string | null;
	readonly dirtyPaths: readonly string[];
	readonly movedHeadRepos: readonly string[];
};

export type SubrepoScanOptions = {
	readonly patchesDir: string;
	readonly treeDir: string;
	readonly patchedRepos: readonly string[] | undefined;
	readonly deep: boolean;
	readonly budgetMs?: number;
	readonly nowMs?: () => number;
};

/** Path to the disposable sub-repo index cache inside a patch set. */
export function subrepoIndexPath(patchesDir: string): string {
	return join(patchesDir, ...SUBREPO_INDEX_PATH.split('/'));
}

/** Read the cache file, degrading cleanly to an empty document if missing or corrupt. */
export function readSubrepoIndex(patchesDir: string): SubrepoIndexFile {
	const path = subrepoIndexPath(patchesDir);
	if (!existsSync(path)) {
		return { codkitSubrepoIndex: SUBREPO_INDEX_SCHEMA_VERSION, trees: {} };
	}
	try {
		const raw = JSON.parse(readFileSync(path, 'utf8'));
		const parsed = subrepoIndexSchema.safeParse(raw);
		if (parsed.success) {
			return parsed.data;
		}
	} catch {
		// Disposable cache: corrupt files rebuild cleanly.
	}
	return { codkitSubrepoIndex: SUBREPO_INDEX_SCHEMA_VERSION, trees: {} };
}

/** Persist the disposable cache file (fail-soft on read-only mounts). */
export function writeSubrepoIndex(patchesDir: string, document: SubrepoIndexFile): void {
	const path = subrepoIndexPath(patchesDir);
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
	} catch {
		// Read-only patchset mounts must not crash read-only status commands.
	}
}

/**
 * Scan dormant nested Git repositories under `treeDir` using Tier 1 pure-FS
 * probing plus a Tier 2 bounded progressive sweep (or full sweep when `deep`).
 */
export function scanDormantSubrepos(options: SubrepoScanOptions): SubrepoIndexReport {
	const now = options.nowMs ?? (() => Date.now());
	const budgetMs = options.budgetMs ?? DEFAULT_SUBREPO_SWEEP_BUDGET_MS;
	const patchedRels = new Set(
		normalizePatchedRepos(options.patchedRepos)
			.filter((entry) => entry !== ROOT_REPO)
			.map(repoRelPath)
	);
	const gitlinks = listGitlinkChildren(options.treeDir, 'HEAD');
	const dormant: { readonly rel: string; readonly dir: string; readonly gitDir: string; readonly gitlinkSha: string }[] = [];
	for (const [rel, gitlinkSha] of [...gitlinks.entries()].sort(([a], [b]) => Buffer.from(a, 'utf8').compare(Buffer.from(b, 'utf8')))) {
		if (patchedRels.has(rel)) continue;
		const dir = join(options.treeDir, ...rel.split('/'));
		const gitDir = resolveGitDir(dir);
		if (gitDir === null) continue;
		dormant.push({ rel, dir, gitDir, gitlinkSha });
	}
	if (dormant.length === 0) {
		return {
			active: false,
			total: 0,
			scannedThisRun: 0,
			coveredThisRun: 0,
			fullSweep: true,
			lastFullSweepAt: null,
			dirtyPaths: [],
			movedHeadRepos: []
		};
	}

	const startMs = now();
	const id = treeId(options.treeDir);
	const indexFile = readSubrepoIndex(options.patchesDir);
	const prevTree: SubrepoTreeIndex = indexFile.trees[id] ?? { cursor: 0, lastFullSweepAt: null, repos: {} };
	const nextRepos: Record<string, SubrepoIndexEntry> = { ...prevTree.repos };

	// Drop stale entries for repos no longer in the dormant set.
	const dormantSet = new Set(dormant.map((item) => item.rel));
	for (const existingKey of Object.keys(nextRepos)) {
		if (!dormantSet.has(existingKey)) {
			delete nextRepos[existingKey];
		}
	}

	// Tier 1: pure-FS probe of HEAD and index stat across all present dormant repos.
	const priorityIndices: number[] = [];
	const remainingIndices: number[] = [];
	const movedHeadRepos: string[] = [];
	const probes = dormant.map((item, idx) => {
		const headSha = readGitHeadSha(item.dir);
		const indexStat = statIndexFile(item.gitDir);
		const cached = prevTree.repos[item.rel];
		if (headSha !== null && headSha !== item.gitlinkSha) {
			movedHeadRepos.push(`//${item.rel}`);
		}
		if (cached === undefined) {
			// Cold start: flag moved HEAD immediately, queue others for bounded Tier 2.
			if (headSha !== null && headSha !== item.gitlinkSha) {
				priorityIndices.push(idx);
			} else {
				remainingIndices.push(idx);
			}
		} else if (cached.headSha !== headSha || cached.indexMtimeMs !== indexStat.mtimeMs || cached.indexSize !== indexStat.size) {
			priorityIndices.push(idx);
		} else {
			remainingIndices.push(idx);
		}
		return { headSha, indexMtimeMs: indexStat.mtimeMs, indexSize: indexStat.size, cached };
	});

	// Order round-robin starting at persisted cursor for remaining repos.
	const startCursor = prevTree.cursor % dormant.length;
	const orderedRemaining = [
		...remainingIndices.filter((idx) => idx >= startCursor),
		...remainingIndices.filter((idx) => idx < startCursor)
	];
	const sweepOrder = [...priorityIndices, ...orderedRemaining];

	const scannedSet = new Set<number>();
	let lastIndexScanned = startCursor;
	const nowIso = new Date(now()).toISOString();

	for (const idx of sweepOrder) {
		if (!options.deep && scannedSet.size > 0 && now() - startMs >= budgetMs) {
			break;
		}
		const item = dormant[idx]!;
		const probe = probes[idx]!;
		const dirty = scanChildWorktree(item.dir, item.rel);
		nextRepos[item.rel] = {
			headSha: probe.headSha,
			indexMtimeMs: probe.indexMtimeMs,
			indexSize: probe.indexSize,
			scannedAt: nowIso,
			dirtyPaths: [...dirty]
		};
		scannedSet.add(idx);
		lastIndexScanned = idx;
	}

	const fullSweep = options.deep || scannedSet.size >= dormant.length;
	const nextCursor = fullSweep ? 0 : (lastIndexScanned + 1) % dormant.length;
	const lastFullSweepAt = fullSweep ? nowIso : prevTree.lastFullSweepAt;

	// Collect dirty paths across all known entries (both freshly scanned and cached hits).
	const dirtyPaths: string[] = [];
	for (const item of dormant) {
		const entry = nextRepos[item.rel];
		if (entry !== undefined) {
			dirtyPaths.push(...entry.dirtyPaths);
		}
	}
	dirtyPaths.sort((left, right) => Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8')));

	writeSubrepoIndex(options.patchesDir, {
		codkitSubrepoIndex: SUBREPO_INDEX_SCHEMA_VERSION,
		trees: {
			...indexFile.trees,
			[id]: {
				cursor: nextCursor,
				lastFullSweepAt,
				repos: nextRepos
			}
		}
	});

	return {
		active: true,
		total: dormant.length,
		scannedThisRun: scannedSet.size,
		coveredThisRun: scannedSet.size,
		fullSweep,
		lastFullSweepAt,
		dirtyPaths,
		movedHeadRepos: movedHeadRepos.sort()
	};
}

/** Honest one-line status summary for dormant DEPS sub-repos. */
export function formatSubrepoIndexLine(report: SubrepoIndexReport, nowMs: number = Date.now()): string {
	const dirtyCount = report.dirtyPaths.length;
	if (report.fullSweep) {
		return `dormant repos scanned ${report.total}/${report.total} (full sweep; ${dirtyCount} dirty)`;
	}
	const age = report.lastFullSweepAt === null ? 'never' : formatAge(nowMs - Date.parse(report.lastFullSweepAt));
	return `dormant repos scanned ${report.scannedThisRun}/${report.total} (${dirtyCount} dirty; last full sweep ${age} — run codkit status --deep)`;
}

function statIndexFile(gitDir: string): { readonly mtimeMs: number | null; readonly size: number | null } {
	try {
		const st = statSync(join(gitDir, 'index'));
		return { mtimeMs: st.mtimeMs, size: st.size };
	} catch {
		return { mtimeMs: null, size: null };
	}
}

function scanChildWorktree(childDir: string, rel: string): readonly string[] {
	const status = runGit({ args: ['status', '--porcelain', '-z', '--ignore-submodules=all'], cwd: childDir });
	if (status.status !== 0) {
		return [];
	}
	return porcelainZEntries(status.stdout).map((entry) => `${rel}/${entry.path}`);
}

function formatAge(deltaMs: number): string {
	if (!Number.isFinite(deltaMs) || deltaMs < 0) return 'just now';
	const seconds = Math.floor(deltaMs / 1000);
	if (seconds < 60) return `${seconds}s ago`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours}h ago`;
	return `${Math.floor(hours / 24)}d ago`;
}
