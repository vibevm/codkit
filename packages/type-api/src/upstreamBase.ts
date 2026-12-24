/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-UPSTREAM-BASE */
// Optional fork-over-fork upstream-base contract: lets a project type declare a
// deterministic secondary upstream layer (applied on top of the raw pin without
// invoking external toolchains in the load path) and excluded nested repos.

import type { ProjectType } from './projectType.ts';

/** One unified patch applied by the upstream base layer to a single file. */
export type UpstreamBasePatchSpec = {
	/** Stable identifier recorded in `Codkit-Upstream-Layer:` trailer. */
	readonly id: string;
	/** Target file path relative to the enclosing repository (POSIX). */
	readonly targetPath: string;
	/** Raw unified diff bytes applied with `git apply --ignore-space-change --ignore-whitespace`. */
	readonly patchBytes: Uint8Array;
};

/** One explicit non-patch file rewrite (e.g. a version-file stamp commit). */
export type UpstreamBaseFileRewrite = {
	/** Stable identifier recorded in `Codkit-Upstream-Layer:` trailer. */
	readonly id: string;
	/** Target file path relative to the enclosing repository (POSIX). */
	readonly targetPath: string;
	/** Exact replacement bytes. */
	readonly bytes: Uint8Array;
	/** File mode (`100644` or `100755`); defaults to `100644`. */
	readonly mode?: '100644' | '100755';
};

/** One batched non-patch file overlay streamed as a single deterministic commit. */
export type UpstreamBaseFileBatch = {
	/** Stable identifier recorded in `Codkit-Upstream-Layer:` trailer. */
	readonly id: string;
	/** Commit subject suffix (`"<layerName>: <subject>"`). */
	readonly subject: string;
	/** Files written by this batch commit in deterministic UTF-8 path order. */
	readonly files: readonly {
		readonly targetPath: string;
		readonly bytes: Uint8Array;
		readonly mode?: '100644' | '100755';
	}[];
};

/** Per-repository upstream-base patches and explicit rewrites. */
export type UpstreamBaseRepoSpec = {
	/** Canonical repo prefix: `"//"` for root or `"//<rel>"` for a nested child repo. */
	readonly repo: string;
	/** Upstream patch files applied in order (1 deterministic commit per patch). */
	readonly patches: readonly UpstreamBasePatchSpec[];
	/** Optional explicit non-patch file rewrites streamed after `patches`. */
	readonly fileRewrites?: readonly UpstreamBaseFileRewrite[];
	/** Optional batched non-patch file overlays streamed after `fileRewrites` (1 commit per batch). */
	readonly fileBatches?: readonly UpstreamBaseFileBatch[];
};

/** An excluded nested Git repository (not a `160000` gitlink in the root repo). */
export type UpstreamBaseExternalRepo = {
	/** Canonical repo prefix, e.g. `"//subrepo"`. */
	readonly repo: string;
	/** Verified 40-hex pin SHA inside the nested repository. */
	readonly pinSha: string;
};

/** Complete deterministic plan returned by `UpstreamBaseArea.plan`. */
export type UpstreamBasePlan = {
	/** Safe Git ref suffix for `refs/heads/codkit/upstream-base/<baseKey>`. */
	readonly baseKey: string;
	/** Subject prefix for generated base commits (`"<layerName>: <targetPath>"`). */
	readonly layerName: string;
	/** Fixed deterministic author name for upstream-base commits. */
	readonly authorName: string;
	/** Fixed deterministic author email for upstream-base commits. */
	readonly authorEmail: string;
	/** Secondary upstream pin string recorded in `Codkit-Upstream-Base-Pin:`. */
	readonly layerPin: string;
	/** SHA-256 digest of all layer inputs (secondary pin + patches + rewrites + external repos). */
	readonly planDigest: string;
	/** Excluded nested Git repositories (ignored in root `info/exclude`, never staged as `160000`). */
	readonly externalRepos: readonly UpstreamBaseExternalRepo[];
	/** Per-repo patches and explicit file rewrites in deterministic repository order. */
	readonly repos: readonly UpstreamBaseRepoSpec[];
	/** Non-fatal warnings discovered while reading the upstream layer. */
	readonly warnings: readonly string[];
};

/** Read-only Git inspection context supplied by the engine. */
export type UpstreamBaseContext = {
	/** Fork tree root directory. */
	readonly treeDir: string;
	/** Raw upstream pin SHA in `treeDir`. */
	readonly rawPinSha: string;
	/** Read raw blob bytes at `<ref>:<path>` from a Git repository (returns null if absent). */
	readonly readGitFile: (repoDir: string, ref: string, path: string) => Uint8Array | null;
	/** Optional batched blob reader (`<ref>:<path>`) avoiding per-file Git spawns; missing paths are omitted. */
	readonly readGitFiles?: (repoDir: string, ref: string, paths: readonly string[]) => ReadonlyMap<string, Uint8Array>;
	/** List file paths recursively at `<ref>` under optional prefix (sorted by UTF-8 bytes). */
	readonly listGitTree: (repoDir: string, ref: string, prefix?: string) => readonly string[];
};

/** One secondary-upstream identity check result returned by `verifyTree`. */
export type UpstreamBaseCheck = {
	readonly ok: boolean;
	readonly name: string;
	readonly detail: string;
	readonly hint?: string;
	readonly errorCode?: 'PIN-UNREACHABLE' | 'NOT-UPSTREAM' | 'CONFIG';
};

/** Context passed to `UpstreamBaseArea.verifyDelta` during `codkit verify`. */
export type UpstreamBaseDeltaContext = UpstreamBaseContext & {
	readonly ownFiles: readonly string[];
	readonly patchedTargets: ReadonlySet<string>;
};

/** One upstream-layer collision or policy finding returned by `verifyDelta`. */
export type UpstreamBaseDeltaProblem = {
	readonly code?: string;
	readonly path: string;
	readonly detail: string;
	readonly hint: string;
};

/** Context passed to `UpstreamBaseArea.withLayerRef` for two-layer upgrade forecasts. */
export type UpstreamBaseLayerRefContext = {
	/** Fork tree root directory. */
	readonly treeDir: string;
	/** Local Git ref (commit, tag, or branch) for the secondary upstream repository. */
	readonly ref: string;
	/** Resolve a local Git ref inside a repository directory to a 40-hex commit SHA, or null if absent. */
	readonly resolveGitCommit: (repoDir: string, ref: string) => string | null;
};

/** Optional contract area for fork-over-fork upstream-base layers. */
export type UpstreamBaseArea = {
	/** Compute the deterministic upstream-base plan from read-only Git lookups. */
	plan(ctx: UpstreamBaseContext): UpstreamBasePlan;
	/** Optional secondary-upstream identity checks run during `check-tree`. */
	verifyTree?(ctx: UpstreamBaseContext): readonly UpstreamBaseCheck[];
	/** Optional upstream-layer collision checks run during `verify`. */
	verifyDelta?(ctx: UpstreamBaseDeltaContext): readonly UpstreamBaseDeltaProblem[];
	/** Optional specialization to a local future ref of the secondary upstream layer (for `forecast --target-layer-ref`). */
	withLayerRef?(ctx: UpstreamBaseLayerRefContext): ProjectType;
};
