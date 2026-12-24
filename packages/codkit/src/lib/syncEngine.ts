/** @scope spec://codkit/modules/codkit/PROP-008#root */
import { decodeTextArtifact } from './artifactCodec.ts';
import { workspaceForkReceipt } from './workspaceReceipt.ts';
import type { WorkspaceRecord } from './workspaceRegistry.ts';
import { pinKey } from './pinIdentity.ts';
// The sync engine: bring the fork tree to the pin and put the delta on it.
// The pseudocode of PROP-008 sec. 3 is normative and this file follows its order.
//
// Three properties shape the implementation, and each of them is a requirement
// rather than a preference:
//
//   * the generated commits are imported as objects, from the pin's tree,
//     with a fixed author and the pin's own date - so their shas are identical
//     on every machine (##NFR-DETERMINISM) and CI caches keyed by them work;
//   * the work tree is moved by rewriting only the files that actually differ
//     from the new tip (##MTIME-DISCIPLINE) - a full checkout would restart every
//     watch daemon in the tree;
//   * `git clean` is never run: untracked content is only ever removed by
//     `--fresh`, and then only what the cleanup whitelist does not protect.
//
// The tree is the truth about what is applied (##TREE-IS-TRUTH); the cache in
// patchset and the mark inside .git are hints that let the next run skip the work.

import { declaredDiscipline } from './discipline.ts';
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import type { ProjectType } from '@codkit/type-api';
import { applyUnified } from './applyUnified.ts';
import { encodeUtf8 } from './bytes.ts';
import { readContainedFile, removeContainedFile, writeContainedFileAtomic } from './containedFile.ts';
import { ensureAdminDirectory, sameEffectivePath } from './containedPath.ts';
import type { CodkitConfig } from './configFile.ts';
import { loadConventions, matchesPatternList } from './conventionsFile.ts';
import type { Conventions } from './conventionsFile.ts';
import { driftDirty, porcelainPaths, porcelainZEntries } from './driftGuard.ts';
import type { DriftResult, PorcelainEntry } from './driftGuard.ts';
import {
	MARKER_BLOCK_DISCARD_HINT,
	emptyWorktreeDiscardPlan,
	markerBlockDirtMessage,
	worktreeDiscardClassifier
} from './discardWorktree.ts';
import { deltaArtifactMap, deltaFiles, treeId } from './fingerprint.ts';
import { generatedOwnCommit, assertGeneratedTargetOwnership, generatedHistoryFingerprint } from './generatedBranch.ts';
import {
	NO_OWN_EXTENSIONS,
	classifyOwnExtensions,
	materializerOf,
	ownExtensionTreePrefixes,
	strandedExtensionClassifier,
	syncOwnExtensions
} from './layers/ownExtensions.ts';
import type { Materializer } from './layers/ownExtensions.ts';
import type { OwnExtensionDivergence, OwnExtensionSyncReport } from './layers/ownExtensions.ts';
import { loadOwnManifest } from './layers/ownManifest.ts';
import type { OwnExtension } from './layers/ownManifest.ts';
import type { GeneratedLayerTarget, GeneratedOwnEvidence } from './generatedBranch.ts';
import { gitOk, runGit, runGitUserPathResolution } from './gitx.ts';
import type { GitEnv } from './gitx.ts';
import { readBlobs, readTreeEntries, writeHistory } from './gitHistory.ts';
import type { HistoryCommit, TreeEntry } from './gitHistory.ts';
import { HOOK_MARKER, isOurs } from './hooksPatchSet.ts';
import type { ProducedInput } from './inputsBuild.ts';
import { inputsOnThisMachine } from './inputsDeclaration.ts';
import { assertInputPlacement } from './inputsPlacement.ts';
import type { InputMode } from './inputsSource.ts';
import {
	appendInputCommits,
	deliverInputs,
	inputTreePaths,
	inputsHistoryFingerprint,
	produceInputs,
	restoreDeliveredInputs,
	warnInputEdits
} from './inputsTree.ts';
import type { InputDelivery } from './inputsTree.ts';
import { provisionBundles } from './bundles.ts';
import type { BundleReport } from './bundles.ts';
import type { Output } from './jsonOut.ts';
import {
	OVERLAYS_DIR,
	checkOverlay,
	isExactOverlayMaterialization,
	loadOverlays,
	overlayDriftErrors,
	renderOverlayTarget,
	writeDevChannel
} from './layers/overlay.ts';
import type { Overlay, OverlayVarContext } from './layers/overlay.ts';
import { RESOURCE_MAP_PATH, assertTargetAtPin, loadResourceMap, resourceSourcePath } from './layers/resource.ts';
import type { ResourceEntry } from './layers/resource.ts';
import { REMOVED_PATH, expandRemovedTargets, loadRemoved, materializedRemovals } from './layers/removed.ts';
import type { RemovedEntry } from './layers/removed.ts';
import { ckError, isCkError } from './messages.ts';
import type { CkError } from './messages.ts';
import { syncAllOwnCode } from './ownCopy.ts';
import { classifyAllOwn, ownMarkFilesOf, ownMarkState } from './ownSides.ts';
import { isBuildOutput, ownedRootOf, ownedRootsOf } from './ownedRoots.ts';
import type { OwnedRoot } from './ownedRoots.ts';
import type { OwnDivergence, OwnSyncReport } from './ownCopy.ts';
import { PATCH_FILE_SUFFIX, encodePatchName } from './patchFormat.ts';
import type { ParsedPatch } from './patchFormat.ts';
import type { ForkDirResolution } from './paths.ts';
import { checkTree, formatCheckLine, localPinShaOf, resolveTreePin } from './treeIdentity.ts';
import type { ResolvedTreePin } from './treeIdentity.ts';
import {
	TREE_CACHE_SCHEMA_VERSION,
	TREE_MARK_SCHEMA_VERSION,
	effectiveGitPath,
	fastPathOk,
	gitCommonDirOf,
	gitDirOf,
	readTreeCache,
	readTreeMark,
	writeTreeCache,
	writeTreeMark
} from './treeCache.ts';
import type { TreeMark } from './treeCache.ts';
import { COMMIT_AUTHOR_EMAIL, COMMIT_AUTHOR_NAME, foreignCommits, treeHeadError, writeConsumedRef } from './treeCommits.ts';
import type { TreeCommit, TreeCommits } from './treeCommits.ts';
import { assertCompletedRebaseMoveSyncTree, completedRebaseMoveForSync, finishCompletedRebaseMoveSync } from './rebaseOntoPinMove.ts';
import { hasRebasePendingRecords } from './rebaseOntoPinPending.ts';
import { refuseOverLiveSyncTransaction } from './syncTransaction.ts';
import { restoreDeltaBytes } from './workTreeBytes.ts';
import {
	buildSubrepoBranches,
	buildSubrepoFastPathChecks,
	checkoutBuiltSubrepos,
	collectPlanChildRepos,
	dryRunChildArtifact,
	gitlinkUpdateCommit,
	restoreMultiRepoDeltaBytes
} from './subrepoSync.ts';
import type { BuiltChildRepo } from './subrepoSync.ts';
import { activeChildRepos, isMultiRepoType, normalizePatchedRepos, repoRelPath, ROOT_REPO, routeTargetPath } from './subrepoMap.ts';
import type { SubrepoMarkEntry } from './treeCache.ts';
import { effectiveChildPinMap, ensureUpstreamBase, readUpstreamBaseBlob, readUpstreamBaseContext } from './upstreamBase.ts';
import type { UpstreamBaseState } from './upstreamBase.ts';
import { acquireCommonRepositoryLock, assertGeneratedRefExclusive, listWorktrees } from './worktrees.ts';
import { acquireWorkspaceRepositoryLock } from './workspaceRepositoryLock.ts';

/** Patch artifacts live here, relative to the patchset root. */
export const PATCHES_DIR = 'delta/patches';

/**
 * Identity of every generated commit; fixed, so the shas are reproducible.
 * Defined next to its detector (the trailer-plus-author check of
 * `treeCommits.ts`, PROP-008 ##TREE-COMMITS-ARE-WORK) and re-exported here,
 * where the commits are built, so the two can never drift apart.
 */
export { COMMIT_AUTHOR_NAME, COMMIT_AUTHOR_EMAIL };

/** Managed block of the tree's effective info/exclude (PROP-005 ##OWN-EXCLUDED-LOCALLY). */
export const EXCLUDE_BEGIN = '# codkit:begin managed';
export const EXCLUDE_END = '# codkit:end managed';

/**
 * The per-worktree exclude file codkit owns, relative to the per-worktree
 * administrative directory (PROP-005 ##OWN-EXCLUDED-LOCALLY). `info/exclude`
 * of the common directory is one file shared by every sibling worktree: a
 * managed block there hides one tree's own paths in all of them, and a second
 * patch set with another own directory would replace the first block. In a
 * repository with more than one worktree the exclusion is therefore
 * worktree-local - this file, plus the per-worktree `core.excludesFile` config
 * key that points Git at it (requires `extensions.worktreeConfig`, which codkit
 * enables; a foreign value of either key is preserved and refused, never
 * overwritten).
 *
 * Lifecycle: rewritten by every load of that worktree; the per-worktree key and
 * file are codkit's own namespace and are never removed automatically - a
 * worktree that stops being managed keeps a harmless one-line exclude file
 * (drop it with `git config --worktree --unset core.excludesFile` if you ever
 * need to). The first worktree-local load also removes codkit's own stale
 * managed block from the shared `info/exclude`, leaving foreign lines intact.
 */
export const OWN_EXCLUDE_RELATIVE_PATH = 'codkit/exclude';

type ManagedBlockPlan = {
	readonly path: string;
	readonly existing: string;
	readonly next: string;
};

type ExcludePlanCommon = ManagedBlockPlan & {
	readonly kind: 'common-block';
	readonly treeDir: string;
	readonly adminRoot: string;
	readonly adminSegments: readonly string[];
};

type ExcludePlanWorktree = ManagedBlockPlan & {
	readonly kind: 'worktree-local';
	readonly treeDir: string;
	readonly adminRoot: string;
	readonly adminSegments: readonly string[];
	/** Our stale managed block in the shared info/exclude to retire, foreign lines untouched. */
	readonly legacyCommon: ManagedBlockPlan | null;
};

type ExcludePlan = ExcludePlanCommon | ExcludePlanWorktree;

/** Environment variable the tree's pre-commit hook lets through. */
export const INTERNAL_COMMIT_ENV = 'CODKIT_INTERNAL_COMMIT';

/** How many paths are passed to one git invocation. */
const PATH_BATCH = 100;

/** How many dirty paths the guard lists before summarizing the rest. */
const DIRTY_LIST_LIMIT = 20;

export type SyncEngineOptions = {
	readonly patchesDir: string;
	readonly resolution: ForkDirResolution;
	readonly config: CodkitConfig;
	/** The project type of the patch set; the family answers all come from it. */
	readonly type: ProjectType;
	readonly out: Output;
	readonly fresh: boolean;
	readonly dryRun: boolean;
	readonly verbose: boolean;
	/**
	 * Channel 2 of the config-overlay layer (PROP-005 ##OVERLAY-TWO-CHANNELS): the
	 * overlay targets are materialized into commits of the generated branch,
	 * between the patches and the resource map (PROP-008 sec. 3).
	 *
	 * Off by default, and deliberately so: a local `load` uses the dev channel and
	 * leaves the upstream files alone, so the tree of a developer never carries a
	 * rewritten overlay target that `git status` would call dirt. `ci` and `publish`
	 * turn it on, on a tree they own.
	 */
	readonly materializeOverlays?: boolean;
	/**
	 * Complete reproducible history for CI/publish: patches, one aggregate own
	 * commit, overlay targets, then resources. A local load leaves this off.
	 */
	readonly generatedBranch?: boolean;
	/**
	 * Build a release snapshot: the codkit licence notice stays out of the own
	 * commit and out of the history fingerprint (PROP-014
	 * ##STD-NOTICE-RELEASE-EXCLUSION). Set by `publish` alone.
	 */
	readonly omitLicenceNotice?: boolean;
	/** Exact immutable patchset commit represented by this materialization. */
	readonly patchSetCommit?: string;
	/** Internal source of Git modes for an object-only scratch patchset checkout. */
	readonly generatedModeSource?: { readonly repositoryRoot: string; readonly ref: string };
	/**
	 * Where the inputs of the configuration come from in this run (PROP-008
	 * ##INPUTS-LOAD): `load` passes the working tree of each input's repository
	 * by default and the pinned commit on request; `ci` and `publish` pass the
	 * pinned commit. Absent, the run delivers no input and leaves what the tree
	 * carries as it is - `save`, `sync` and the cycle rebuild the tree without
	 * asking another repository for anything.
	 */
	readonly inputs?: InputMode;
	/**
	 * `ci` and `publish` (PROP-007 ##INPUTS-GENERATED): on a generated branch the
	 * inputs are one commit each on top of the history, from their pinned
	 * commits, instead of untracked files.
	 */
	readonly commitInputs?: boolean;
	/**
	 * Only `save` sets this. It has just extracted every change of the tree into
	 * patchset, so what the guard would call unextracted work is exactly the work it
	 * is about to put on the branch (PROP-008 sec. 4, step 3). No other caller may
	 * skip the guard.
	 */
	readonly skipDriftGuard?: boolean;
	/**
	 * Only `load --discard` sets this (decision D11). The operator named the loss
	 * in advance, so the commits half of the guard stops protecting what this run
	 * was asked to drop: the rebuild moves HEAD off them the way it always could,
	 * and the consumed ref, written before the rebuild performs the drop, keeps
	 * them diagnosable (PROP-006 ##CONSUMED-REFS). The two file halves of the
	 * guard stay armed - the flag speaks about commits, never about unextracted
	 * edits - and so do the D8 refusals: a rewritten line or a HEAD off the
	 * branch is a position to correct, not a thing to bury.
	 */
	readonly discardTreeCommits?: boolean;
	/**
	 * Only `load --fresh --discard` sets this (PROP-007
	 * ##CMD-LOAD-DISCARD-WORKTREE). It widens the sacrifice by name from the
	 * commits to the working-tree edits of tracked upstream files that carry no
	 * marker block: the run plans them before its first write, restores exactly
	 * those paths to the tip, and then does its ordinary `--fresh` pass over
	 * them. It is a separate option rather than a second meaning of
	 * `discardTreeCommits`, because the two-way `sync` sets that one on a run
	 * whose whole purpose is to extract the working-tree edits first: there the
	 * flag speaks about commits and must go on speaking about commits alone.
	 * Ignored without `--fresh` - a plain `load --discard` keeps refusing over
	 * edits.
	 */
	readonly discardWorktreeEdits?: boolean;
	/**
	 * Only the `load` command sets this (PROP-008 ##DRIFT-GUARD-PREDICATE, the
	 * stranded exception of modules/vscode/PROP-002 ##OWN-EXTENSION-STRANDED). It hands the
	 * guard the one predicate that says which untracked directory under
	 * the materialization root is a directory nobody declares any more, so a plain
	 * `load` passes over it instead of refusing over a directory it neither
	 * writes into nor removes. It takes effect without `--fresh` only: a fresh
	 * run counts no untracked path as dirt to begin with, and every other caller
	 * of the engine - `ci`, `publish`, `cycle`, the two-way `sync`, the rebuild
	 * of `save` - leaves the predicate off and keeps the rule about a new file
	 * in the upstream zone exactly as it was.
	 */
	readonly passStrandedExtensions?: boolean;
	/** Internal crash recovery: rebuild even when cache/mark would take the fast path. */
	readonly forceApply?: boolean;
	/** Offline mode (`--ci` or `--offline`): bundle provisioning never fetches and refuses missing/mismatched archives. */
	readonly offline?: boolean;
	/** Test seam around the only two post-checkout durable metadata windows. */
	readonly checkpoint?: (checkpoint: 'worktree-moved' | 'mark-written') => void;
	/** Test seam of the branch build: its scratch index is on disk (PROP-013 ##BRANCH-BUILD-CRASH-TESTS). */
	readonly branchCheckpoint?: (checkpoint: 'scratch-written') => void;
	/**
	 * Only the two-way `codkit sync` sets this (campaign decision D20): it owns
	 * the live transaction on disk and calls the engine for its halves, so the
	 * CK-E-SYNC-IN-PROGRESS refusal of step 0 must not fire against its own
	 * record. No other caller may skip it.
	 */
	readonly skipSyncInProgressCheck?: boolean;
};

export type SyncStatus = 'unfit' | 'dirty' | 'broken' | 'up-to-date' | 'applied' | 'dry-run' | 'blocked';

export type SyncResult = {
	readonly exitCode: number;
	readonly status: SyncStatus;
	readonly branch: string;
	readonly branchTip: string | null;
	readonly artifacts: number;
	readonly own: OwnSyncReport;
	readonly cleaned: number;
	/** Work-tree files rewritten to reach the new tip. */
	readonly changedFiles: number;
	/** Which files those were; `save` asserts on this list (PROP-008 sec. 4). */
	readonly changedPaths: readonly string[];
	/**
	 * Targets whose rewrite is explained by a non-patch materialization: every
	 * resource/overlay target in the complete materializable plan, plus every
	 * delivered own-code target. `save` needs the complete set even when the
	 * selected local channel omits overlays or carries own code outside Git:
	 * moving from a provisional/full tip to that channel legitimately rewrites
	 * those targets. Any changed path outside this set remains unexplained
	 * (PROP-007 sec. 7).
	 */
	readonly nonPatchTargets: readonly string[];
	/** Collision-free own targets carried by a full generated branch. */
	readonly generatedOwnPaths: readonly string[];
	readonly dirtyFiles: readonly string[];
	readonly broken: readonly string[];
	/** Shas this run dropped by name (`load --discard`); empty otherwise. */
	readonly discarded: readonly string[];
	/** The consumed ref that keeps the dropped commits reachable; null when none. */
	readonly discardedRef: string | null;
	/**
	 * Working-tree paths this run dropped by name (`load --fresh --discard`),
	 * in plan order and one for one with the `discard <path>` lines it printed
	 * (##CMD-LOAD-DISCARD-WORKTREE). A dry run plans but discards nothing, so
	 * this stays empty there.
	 */
	readonly discardedPaths: readonly string[];
	/** Why the fast path was refused; null when it was taken. */
	readonly fastPathReason: string | null;
	/**
	 * Files the delta writes whose working copy this run gave the tip's bytes
	 * back, because git's checkout had converted them (PROP-008
	 * ##WORKTREE-DELTA-BYTES); in path order, empty when none needed it.
	 */
	readonly restoredBytes: readonly string[];
	/** The inputs this run delivered into the tree (##INPUTS-LOAD); empty when it delivered none. */
	readonly inputs: readonly InputDelivery[];
	/** What the run did about the bundles (PROP-008 ##BUNDLES-LOAD); empty when it provisioned none. */
	readonly bundles: readonly BundleReport[];
	/** Per-child-repo generated tips in multi-repo mode (`"//v8" -> sha`); omitted for single-repo trees. */
	readonly subrepoTips?: Readonly<Record<string, string>> | undefined;
};

type PatchArtifact = {
	readonly kind: 'patch';
	readonly id: string;
	readonly target: string;
	readonly artifactPath: string;
	readonly patch: ParsedPatch;
};

type ResourceArtifact = {
	readonly kind: 'resource';
	readonly id: string;
	readonly target: string;
	readonly artifactPath: string;
	readonly entry: ResourceEntry;
};

/** One materialized overlay target; several overlay files may feed one. */
type OverlayArtifact = {
	readonly kind: 'overlay';
	readonly id: string;
	readonly target: string;
	readonly artifactPath: string;
	readonly overlays: readonly Overlay[];
};

/** One materialized removal entry (file or whole directory subtree) from delta/removed.json v2. */
type RemovedArtifact = {
	readonly kind: 'removed';
	readonly id: string;
	readonly target: string;
	readonly artifactPath: string;
	readonly entry: RemovedEntry;
};

type Artifact = PatchArtifact | ResourceArtifact | OverlayArtifact | RemovedArtifact;

const NO_OWN: OwnSyncReport = { copied: 0, removed: 0, total: 0 };

/**
 * One `load`. The caller holds the lock and owns the output envelope; this
 * function does the work and reports what happened.
 */
export function runSync(options: SyncEngineOptions): SyncResult {
	const { patchesDir, resolution, config, out, dryRun } = options;
	const tree = resolution.path;
	const branch = `${config.generatedBranchPrefix}${pinKey(config.pin)}`;
	let generatedBranch = options.generatedBranch === true;
	// Only a release snapshot leaves the licence notice out; every other
	// generated branch carries it (PROP-014 ##STD-NOTICE-RELEASE-EXCLUSION).
	const omitLicenceNotice = options.omitLicenceNotice === true;
	let materializeOverlays = generatedBranch || options.materializeOverlays === true;
	let completedRebase: ReturnType<typeof completedRebaseMoveForSync> = null;

	// 0. A live two-way sync leaves the tree half one state and half another;
	// this engine is what applies and rebuilds, so it is the first thing to
	// refuse over that (PROP-008 ##SYNC-TWO-PASS, decision D20). Only the sync
	// that owns the record passes its halves through (skipSyncInProgressCheck).
	if (options.skipSyncInProgressCheck !== true && refuseOverLiveSyncTransaction(patchesDir, 'load', out)) {
		return result('blocked', 1, { branch });
	}

	// 1. Is this the tree we think it is, and may we write to it?
	const identity = checkTree(resolution, config, { mode: dryRun ? 'read' : 'write', type: options.type });
	if (options.verbose) {
		for (const check of identity.checks) {
			out.diag(formatCheckLine(check));
		}
	}
	if (identity.fatal !== null) {
		out.addError(identity.fatal.toPayload());
		return result('unfit', 2, { branch });
	}
	const resolvedPin = identity.resolvedPin;
	const localPinSha = resolvedPin?.localSha ?? config.pin.sha;
	// Every directory the delta owns, the own root first (PROP-016
	// ##TYPE-AREA-LAYOUT). Mirroring, the drift guard, the exclusion, the
	// generated snapshot and the mark all work over this list.
	const roots = ownedRootsOf(options.type, config.typeConfig, { treeDir: tree, pinSha: localPinSha });
	// 1b. The shared-ref preflight runs before any dirt verdict, unconditionally
	// (the D7 ruling of 2026-09-06, spike S0.12; PROP-008 §4): a sibling's
	// commit on the shared branch leaves THIS tree's index staged against a HEAD
	// nobody here moved - phantom dirt whose cause is the sharing, so the
	// sharing is what the refusal names, advising no command. The locked
	// preflight of step 9 stays: this one orders the diagnosis, that one guards
	// the mutation. `--dry-run` mutates nothing and keeps skipping both.
	if (!dryRun) {
		try {
			assertGeneratedRefExclusive(tree, `refs/heads/${branch}`);
		} catch (error) {
			if (isCkError(error) && error.code === 'WORKTREE-REF-SHARED') {
				out.addError(error.toPayload());
				return result('unfit', 2, { branch });
			}
			throw error;
		}
	}
	const upstreamBase = readUpstreamBaseContext(tree, localPinSha, options.type);
	for (const warning of upstreamBase.warnings) {
		out.warn(warning);
	}
	const extraBaseRepos = [...upstreamBase.touchedChildRepos, ...upstreamBase.externalRepos];
	const baseChildPins = effectiveChildPinMap(upstreamBase);
	const effectiveRootForDrift = upstreamBase.active ? (upstreamBase.rootTip ?? localPinSha) : localPinSha;

	if (options.forceApply === true) {
		const drift = driftDirty(materializerOf(options.type), tree, roots, patchesDir, {
			workspace: config.workspace?.record,
			generated: { pinSha: effectiveRootForDrift, branch },
			patchedRepos: activeChildRepos(options.type, extraBaseRepos),
			protectNestedGitRepos: options.type.layout.protectNestedGitRepos,
			effectiveChildBaseShas: baseChildPins
		});
		const head = treeHeadError(drift.treeCommits, branch);
		if (head !== null) {
			out.addError(head.toPayload());
			return result('dirty', 1, { branch, dirtyFiles: drift.files });
		}
		// ##FORCED-LOAD-OWN-DELIVERY: an own file that only patchset moved is no
		// refusal here. A cycle that fixed or retired an own file of the patch set
		// during resolve leaves the tree holding the copy the last load delivered
		// (modified or deleted on the patchset side), and the drift guard of step 4
		// tells which side moved from the mark: it delivers the patch-set side and
		// refuses an edit made in the tree. Every other dirt still stops a forced
		// load before it touches anything.
		const mark = readTreeMark(tree);
		const ownPatchsetOnly =
			drift.upstream.length === 0 &&
			drift.commits.length === 0 &&
			drift.own.every((divergence) => {
				if (divergence.kind !== 'tree-only') {
					return true;
				}
				const markFiles = ownMarkFilesOf(mark, divergence.owned);
				return markFiles !== null && Object.hasOwn(markFiles, divergence.relative);
			}) &&
			drift.extensions.every((divergence) => divergence.kind === 'patchset-only');
		if (drift.dirty && !ownPatchsetOnly) {
			throw ckError('DIRTY-TREE', 'forced load recovery requires a completely clean fork tree');
		}
	}
	if (!dryRun && !hasRebasePendingRecords(patchesDir)) {
		completedRebase = completedRebaseMoveForSync(patchesDir, tree);
		if (completedRebase !== null) {
			generatedBranch = true;
			materializeOverlays = true;
		}
	}

	// The inputs of the configuration (PROP-008 ##INPUTS-LOAD): their
	// directories are hidden like the owned ones - those declared, and those the
	// tree still carries from an earlier declaration until this run takes them
	// away. They are committed instead only on a generated branch of `ci` and
	// `publish` (##INPUTS-GENERATED). A relative repository is located against
	// the root of the patch set, where codkit.json and codkit.local.json are
	// (##INPUTS-LOCAL-REPOSITORY): a run that reads a patchset commit from a
	// snapshot locates it against the repository that commit belongs to.
	const declaredInputs = inputsOnThisMachine(options.generatedModeSource?.repositoryRoot ?? patchesDir, config.inputs ?? []);
	const inputMode = options.inputs;
	const committingInputs = generatedBranch && options.commitInputs === true && inputMode !== undefined && declaredInputs.length > 0;
	if (committingInputs && inputMode !== 'pinned') {
		throw ckError('INTERNAL', 'a generated branch takes the inputs from their pinned commits only');
	}
	const inputPaths = inputTreePaths(tree, declaredInputs, (text) => out.warn(text));
	const externalExcludePaths = [...upstreamBase.externalRepos].map(repoRelPath);

	// A shared file is classified before any mutation. A malformed managed
	// block is a human decision: load must not repair it after moving refs or
	// rewriting work-tree files.
	let excludePlan: ExcludePlan;
	try {
		excludePlan = planExclude(tree, roots, undefined, [...inputPaths, ...externalExcludePaths]);
	} catch (error) {
		return reportBroken(out, error, branch);
	}
	// 2. The config-overlay layer states what it expects the pin to look like,
	// and that expectation is checked on every load (##OVERLAY-DRIFT-DETECTOR):
	// upstream moving a key an intervention is written against must be loud here,
	// not at packaging time. Every mismatch is reported, not only the first.
	let overlays: readonly Overlay[];
	try {
		overlays = loadOverlays(patchesDir, options.type);
		const drift = overlays.flatMap(
			(overlay) => checkOverlay(overlay, { type: options.type, treeDir: tree, pinSha: localPinSha, pinOnly: true }).drift
		);
		if (drift.length > 0) {
			for (const error of overlayDriftErrors(drift)) {
				out.addError(error.toPayload());
			}
			return result('broken', 1, { branch, broken: [...new Set(drift.map((entry) => entry.artifactPath))] });
		}
	} catch (error) {
		return reportBroken(out, error, branch);
	}
	let prebuiltPlan: readonly Artifact[];
	let prebuiltConventions: Conventions;
	let ownershipEvidence: GeneratedOwnEvidence;
	try {
		prebuiltConventions = loadConventions(options.type, patchesDir);
		prebuiltPlan = buildPlan(patchesDir, prebuiltConventions, overlays, warnFrom(out));
		ownershipEvidence = assertGeneratedTargetOwnership(patchesDir, options.type, roots, layerTargets(prebuiltPlan), omitLicenceNotice);
	} catch (error) {
		return reportBroken(out, error, branch);
	}
	// ##INPUTS-PLACEMENT: every `to` is checked on every run that writes the
	// exclude block, whether or not it delivers inputs - a line of that block
	// hides what git would otherwise show.
	assertInputPlacement({
		inputs: declaredInputs,
		treeDir: tree,
		pinSha: localPinSha,
		type: options.type,
		roots,
		cleanupWhitelist: prebuiltConventions.cleanupWhitelist,
		deliveredTargets: prebuiltPlan.map((artifact) => artifact.target)
	});

	// 3. What patchset asks for, and what this tree was last brought to. Reading
	// them is free of effects, and the guard below needs to know which side of
	// an own-code difference moved. The walk is taken once: the fingerprint and
	// the mark's artifact map below read the same files (##DELTA-FINGERPRINT,
	// ##TREE-MARK).
	const deltaState = deltaFiles(patchesDir, config.pin.sha, declaredDiscipline(config));
	const delta = deltaState.fingerprint;
	const historyFingerprint = generatedBranch
		? generatedHistoryFingerprint(delta, patchesDir, options.type, roots, omitLicenceNotice, options.generatedModeSource)
		: delta;
	// A committed input is part of the history, so its declaration is part of
	// what the fast path compares: a new pin of an input rebuilds the branch.
	const fingerprint = committingInputs ? inputsHistoryFingerprint(historyFingerprint, declaredInputs) : historyFingerprint;
	const id = treeId(tree);
	const warn = (text: string): void => {
		out.warn(text);
	};
	const cache = readTreeCache(patchesDir, id, warn);
	const mark = readTreeMark(tree, warn);

	// The variable context every materialization of this run uses, guard
	// included: the classified bytes and the bytes of the eventual apply must be
	// the same bytes, or the classification would certify something else.
	const context = overlayVarContext(config, pinCommitDate(tree, localPinSha), options.patchSetCommit ?? patchSetCommitId(patchesDir));

	// The state `--discard` asked to drop (D11): captured by the guard below,
	// performed by the rebuild of step 9, and kept diagnosable by the consumed
	// ref that the rebuild writes before it makes the commits unreachable. Null
	// until the guard sees both the flag and the commits.
	let discard: { readonly head: string; readonly commits: readonly TreeCommit[] } | null = null;
	// The working-tree half of the same sacrifice (##CMD-LOAD-DISCARD-WORKTREE):
	// the tracked upstream paths this run may return to the tip. Planned by the
	// guard below, printed before the first write, restored in step 9 - and only
	// with `--fresh`, which is the pass that has an answer for the rest of the
	// tree.
	const discardWorktreeEdits = options.fresh && options.discardWorktreeEdits === true;
	const worktreePlan = emptyWorktreeDiscardPlan();
	let discardedPaths: readonly string[] = [];

	// 4. Drift guard: never overwrite work that was not extracted back to patchset.
	if (!dryRun && options.skipDriftGuard !== true && completedRebase === null) {
		// --fresh is about to remove untracked paths by the whitelist, so they
		// are not counted as unextracted work in that run. The same run may also
		// replace a tracked overlay target that carries exactly the strict
		// composition of the configured overlays (##OVERLAY-KNOWN-MATERIALIZATION):
		// `overlay apply` writes those bytes for packaging, and refusing them
		// would lock the tree out of dev mode with no codkit command able to
		// return it. Every other byte of the target stays dirt, and an ordinary
		// `load` gets no exemption at all - it may answer the fast path "up to
		// date" and leave the materialization standing as if it were dev state.
		//
		// The one exemption a plain `load` does get is the other way round
		// (##DRIFT-GUARD-PREDICATE, the stranded exception): a directory under
		// the materialization root that no record declares is a directory this run
		// neither writes into nor removes, so refusing over it would guard
		// nothing and lock the daily command after a legal change of the patch
		// set. `--fresh` does not need it, and no other caller sets the option.
		const materialized: string[] = [];
		const passStranded = options.passStrandedExtensions === true && !options.fresh;
		const driftMaterializer = materializerOf(options.type);
		const drift = driftDirty(materializerOf(options.type), tree, roots, patchesDir, {
			untrackedIsDirt: !options.fresh,
			workspace: config.workspace?.record,
			generated: { pinSha: effectiveRootForDrift, branch },
			patchedRepos: activeChildRepos(options.type, [
				...prebuiltPlan.filter((item) => item.kind === 'patch').map((item) => item.patch.header.repo),
				...extraBaseRepos
			]),
			protectNestedGitRepos: options.type.layout.protectNestedGitRepos,
			effectiveChildBaseShas: baseChildPins,
			...(options.fresh
				? { isKnownMaterialization: overlayMaterializationClassifier(overlays, tree, localPinSha, context, materialized) }
				: {}),
			...(passStranded && driftMaterializer !== null
				? { isStrandedExtension: strandedExtensionHook(driftMaterializer, patchesDir, tree, localPinSha) }
				: {}),
			...(discardWorktreeEdits ? { isDiscardable: worktreeDiscardClassifier(tree, prebuiltConventions, worktreePlan) } : {})
		});
		// The D8 refusals come before the dirt verdict: a rewritten line below
		// the generated tip, or a HEAD carrying work outside the generated
		// branch, is not "dirt" to be extracted but a position to be corrected.
		const head = treeHeadError(drift.treeCommits, branch);
		if (head !== null) {
			out.addError(head.toPayload());
			return result('dirty', 1, { branch, dirtyFiles: drift.files });
		}
		// --discard lifts exactly the third half (D11). With commits present the
		// state is captured now, whatever the verdict below does with the rest of
		// the dirt: a refusal simply never reaches the rebuild that would use it.
		// Without commits there is nothing the flag was asked to do, and the run
		// says so instead of pretending it discarded anything.
		if (options.discardTreeCommits === true) {
			if (drift.treeCommits.commits.length === 0) {
				// Silent when the working-tree half found something: the flag was
				// asked to do a job and did one, and the plan lines below say
				// which. Only a run with nothing at all to drop says so.
				if (worktreePlan.discard.length === 0) {
					out.info('discard: no fork-tree commits above the generated tip; nothing to drop');
				}
			} else {
				discard = { head: drift.treeCommits.head, commits: drift.treeCommits.commits };
			}
		}
		// The dirt refusal itself, shared by the halves that fire it: the listing
		// is the same whichever half carries the work, only the message names
		// which one.
		const refuseDrift = (message: string, hint?: string): SyncResult => {
			for (const path of drift.files.slice(0, DIRTY_LIST_LIMIT)) {
				out.info(`  dirty: ${path}`);
			}
			if (drift.files.length > DIRTY_LIST_LIMIT) {
				out.info(`  ... and ${drift.files.length - DIRTY_LIST_LIMIT} more`);
			}
			out.addError({
				code: 'DIRTY-TREE',
				message,
				hint: hint ?? 'run codkit save, or codkit status; codkit load --discard drops tree commits deliberately'
			});
			return result('dirty', 1, { branch, dirtyFiles: drift.files });
		};
		// The commits half is decided here, on its own and before the file-dirt
		// verdict: it is about commits, and no own-side verdict may subordinate
		// it. Wired one level deeper - inside the verdict, under `unextracted` -
		// a `patchset-side` verdict warned and continued, and the rebuild moved
		// the branch off commits that stayed reachable from the reflog alone:
		// the exact silent loss this half exists to make impossible
		// (##TREE-COMMITS-ARE-WORK). Only the captured discard lifts it (D11);
		// a tree without commits never sees this refusal, and the file halves
		// below keep their own verdicts.
		if (drift.commits.length > 0 && discard === null) {
			return refuseDrift(`${drift.commits.length} commit(s) in the fork tree since the last codkit apply are not in patchset yet`);
		}
		if (drift.dirty) {
			const artifacts =
				mark !== null && mark.pinSha === localPinSha && mark.branchTip === drift.treeCommits.head ? (mark.artifacts ?? null) : null;
			const verdict = judgeOwnSides(drift, patchesDir, tree, roots, mark, fingerprint, driftMaterializer, artifacts);
			if (verdict.kind === 'both-sides') {
				out.addError(verdict.error.toPayload());
				return result('dirty', 1, { branch, dirtyFiles: drift.files });
			}
			if (verdict.kind === 'unextracted') {
				// The one exemption: the dirt is the commits and nothing else, so
				// the refusal would be protecting exactly what the operator asked
				// to drop. File dirt or an own divergence keeps the refusal - the
				// flag speaks about commits, never about edits. Commits reach this
				// branch only under `--discard` (without it the refusal above
				// fired), and the message still names them: they are the dirt the
				// listing shows, even though the edits are what stops this run.
				if (discard === null || !commitsOnlyDirt(drift)) {
					// A block is what `--discard` may never bury
					// (##CMD-LOAD-DISCARD-WORKTREE): the file may hold an
					// intervention nobody extracted yet, so the refusal names
					// those paths and sends the operator to `save` rather than
					// repeating the generic recipe.
					if (worktreePlan.markerCarrying.length > 0) {
						return refuseDrift(markerBlockDirtMessage(worktreePlan.markerCarrying), MARKER_BLOCK_DISCARD_HINT);
					}
					// A plain load makes no exemption for a materialized overlay
					// target (##OVERLAY-KNOWN-MATERIALIZATION), but it names the ones
					// it sees and the recipe, which is codkit's own and not git's.
					const materializedTargets =
						options.fresh || drift.commits.length > 0
							? []
							: drift.upstream.filter(overlayMaterializationClassifier(overlays, tree, localPinSha, context, []));
					if (materializedTargets.length > 0) {
						const only = materializedTargets.length === drift.files.length;
						return refuseDrift(
							`${drift.files.length} path(s) in the fork tree carry changes that are not in patchset yet; ` +
								`${materializedTargets.length} of them hold the exact overlay materialization (${materializedTargets.join(', ')}), which only codkit load --fresh replaces`,
							only
								? 'run codkit load --fresh: it returns the materialized overlay targets to the development channel (overlay apply and codkit package --keep-overlay leave that state behind)'
								: 'run codkit save for the other changes, or codkit status; codkit load --fresh then replaces the materialized overlay targets'
						);
					}
					return refuseDrift(
						drift.commits.length > 0
							? `${drift.commits.length} commit(s) in the fork tree since the last codkit apply are not in patchset yet`
							: `${drift.files.length} path(s) in the fork tree carry changes that are not in patchset yet`
					);
				}
				// Exempted: the commits are the payload of this run, the rebuild
				// below is the answer to them, and there is nothing to warn about.
			} else {
				out.warn(verdict.text, 'PATCHSET-SIDE-EDIT');
			}
		}
		// Said out loud because the tree did look dirty a moment ago: these bytes
		// were certified as codkit's own packaging state, and this run replaces
		// them (a --fresh run never takes the fast path, so it always does).
		if (materialized.length > 0) {
			out.info(`fresh: ${materialized.join(', ')} carries the exact overlay materialization; this run replaces it`);
		}
		// The plan, printed once the guard has let the run through and still
		// before its first write (R14): what step 9 restores is this list and
		// nothing besides it, so a refusal above never leaves a plan standing
		// that nobody executed.
		discardedPaths = [...worktreePlan.discard];
		for (const path of discardedPaths) {
			out.info(`discard ${path}`);
		}
	}
	// A dry run does not arm the guard (##DRIFT-GUARD-PREDICATE), so the forecast
	// classifies the same tracked dirt on its own. It prints the same plan and
	// writes nothing - and reports nothing as discarded either, because nothing
	// was.
	if (dryRun && discardWorktreeEdits) {
		driftDirty(materializerOf(options.type), tree, roots, patchesDir, {
			untrackedIsDirt: false,
			workspace: config.workspace?.record,
			generated: { pinSha: effectiveRootForDrift, branch },
			patchedRepos: activeChildRepos(options.type, [
				...prebuiltPlan.filter((item) => item.kind === 'patch').map((item) => item.patch.header.repo),
				...extraBaseRepos
			]),
			protectNestedGitRepos: options.type.layout.protectNestedGitRepos,
			effectiveChildBaseShas: baseChildPins,
			isKnownMaterialization: overlayMaterializationClassifier(overlays, tree, localPinSha, context, []),
			isDiscardable: worktreeDiscardClassifier(tree, prebuiltConventions, worktreePlan)
		});
		for (const path of worktreePlan.discard) {
			out.info(`discard ${path}`);
		}
	}

	// 4b. The inputs a tree carries untracked are built now, before the first
	// write of the run, so a failing build leaves the tree as it was; the edits
	// found in their directories are named before anything replaces them
	// (##INPUTS-LOAD, ##INPUTS-EDITS). A dry run builds none.
	const deliveringInputs = inputMode !== undefined && !committingInputs && !dryRun;
	let producedInputs: readonly ProducedInput[] = [];
	if (deliveringInputs) {
		warnInputEdits(tree, declaredInputs, out);
		producedInputs = produceInputs({
			workspace: config.workspace,
			treeDir: tree,
			inputs: declaredInputs,
			mode: inputMode,
			rebuild: options.fresh,
			out,
			verbose: options.verbose
		});
	} else if (dryRun && inputMode !== undefined && declaredInputs.length > 0) {
		out.info(`inputs: ${declaredInputs.length} declared; a dry run builds and delivers none`);
	}

	// 5. The fast path.
	// --fresh is an explicit request for a from-scratch pass: it must not be
	// answered with "up to date", or the cleanup it asks for would never run.
	const planChildRepos = collectPlanChildRepos(tree, options.type, prebuiltPlan, extraBaseRepos);
	const subrepoChecks = buildSubrepoFastPathChecks(tree, localPinSha, branch, mark, planChildRepos, baseChildPins);
	const verdict =
		completedRebase !== null
			? ({ ok: false, reason: 'completed rebase receipt requires exact reconciliation' } as const)
			: options.forceApply === true
				? ({ ok: false, reason: 'post-checkout recovery was requested' } as const)
				: options.fresh
					? ({ ok: false, reason: '--fresh was requested' } as const)
					: fastPathOk({
							treeDir: tree,
							branch,
							cache,
							mark,
							pinSha: localPinSha,
							deltaFingerprint: fingerprint,
							...(subrepoChecks.length === 0 ? {} : { subrepoChecks }),
							...(upstreamBase.active ? { expectedUpstreamBaseSha: upstreamBase.fresh ? upstreamBase.rootTip : null } : {})
						});
	if (verdict.ok) {
		const fastSubrepoTips =
			mark?.subrepos === undefined
				? undefined
				: Object.fromEntries(Object.entries(mark.subrepos).map(([repo, entry]) => [repo, entry.branchTip]));
		if (dryRun) {
			out.info('up to date');
			return result('up-to-date', 0, {
				branch,
				branchTip: cache?.branchTip ?? null,
				generatedOwnPaths: generatedBranch ? generatedOwnPathsOf(ownershipEvidence) : [],
				...(fastSubrepoTips === undefined ? {} : { subrepoTips: fastSubrepoTips })
			});
		}
		// The branch vouches for the content of the files the delta writes, not
		// for the bytes an earlier checkout left of them (##WORKTREE-DELTA-BYTES):
		// this is also where a tree written before that rule heals.
		const restoredBytes = restoreDeltaBytesOf(tree, prebuiltPlan, out, planChildRepos);
		// Own code is verified on every run: locally it is not part of the
		// branch commits, so the branch cannot vouch for it. The own extensions
		// are materialized on the same terms (##OWN-EXTENSION-UNIT).
		const own = syncAllOwnCode(patchesDir, tree, roots);
		const materializer = materializerOf(options.type);
		const ownExtensions =
			materializer === null ? NO_OWN_EXTENSIONS : syncOwnExtensions(materializer, patchesDir, tree, declaredOwnExtensions(patchesDir));
		writeExcludePlan(excludePlan, undefined, config.workspace?.record.id);
		// The inputs are delivered on every run, like own code: the branch
		// cannot vouch for files it does not carry.
		const inputs = deliveringInputs ? deliverInputs({ workspace: config.workspace, treeDir: tree, produced: producedInputs, out }) : [];
		// The bundles follow the inputs: a developer's and a packager's cache, never a commit (##BUNDLES-LOAD).
		const bundles = deliveringInputs
			? provisionBundles({
					type: options.type,
					config,
					patchesDir,
					treeDir: tree,
					context,
					out,
					mode: 'load',
					...(options.offline === true ? { offline: true } : {})
				})
			: [];
		writeTreeHook(tree, branch, out);
		reportOwn(out, own);
		reportOwnExtensions(out, ownExtensions);
		out.info('up to date');
		return result('up-to-date', 0, {
			branch,
			branchTip: cache?.branchTip ?? null,
			own,
			generatedOwnPaths: generatedBranch ? generatedOwnPathsOf(ownershipEvidence) : [],
			restoredBytes,
			inputs,
			bundles,
			...(fastSubrepoTips === undefined ? {} : { subrepoTips: fastSubrepoTips })
		});
	}
	if (options.verbose) {
		out.diag(`full apply: ${verdict.reason}`);
	}

	const conventions = prebuiltConventions;

	let cleaned = 0;

	// 7. The artifacts, in the order PROP-008 sec. 3 fixes: patches by file name,
	// then the overlay targets (CI and publish only), then the resource map by
	// target. Full generated history inserts its one aggregate own-code atom at
	// the patch/overlay boundary. The order is part of the resulting commit ids.
	let plan: readonly Artifact[];
	try {
		plan = materializeOverlays ? prebuiltPlan : prebuiltPlan.filter((artifact) => artifact.kind !== 'overlay');
	} catch (error) {
		return reportBroken(out, error, branch);
	}

	if (dryRun) {
		return dryRunPlan(options, plan, context, branch, upstreamBase);
	}

	// 8. Build the commits in a temporary index; the work tree is not touched.
	// A generated branch of `ci` and `publish` ends with one commit per input,
	// built from its pinned commit (##INPUTS-GENERATED); the tree keeps no
	// record of them, so the only reuse is of a build of the same content.
	const committedInputs = committingInputs
		? produceInputs({
				workspace: config.workspace,
				treeDir: tree,
				inputs: declaredInputs,
				mode: 'pinned',
				rebuild: false,
				out,
				verbose: options.verbose
			})
		: [];
	let ensuredBase: UpstreamBaseState;
	let built: BuildOutcome;
	try {
		ensuredBase = ensureUpstreamBase({ treeDir: tree, rawPinSha: localPinSha, type: options.type, onWarn: warnFrom(out) });
		built = buildBranch(
			completedRebase === null ? options : { ...options, generatedBranch: true, materializeOverlays: true },
			plan,
			context,
			id,
			committedInputs,
			ensuredBase
		);
	} catch (error) {
		return reportBroken(out, error, branch);
	}
	if (completedRebase !== null) {
		const builtTree = runGit({ args: ['rev-parse', '--verify', `${built.top}^{tree}`], cwd: tree });
		const treeSha = builtTree.stdout.trim();
		if (builtTree.status !== 0 || !/^[0-9a-f]{40}$/.test(treeSha)) {
			throw ckError('ARTIFACT-BROKEN', 'cannot preflight generated tree while consuming completed rebase receipt');
		}
		assertCompletedRebaseMoveSyncTree(patchesDir, tree, completedRebase.desiredTree, treeSha);
	}

	// 9. Move the tree to the new tip, rewriting only what differs. The ref
	// mutation is guarded (##GENERATED-REF-WORKTREE-PREFLIGHT): under the
	// common-repository lock, a fresh worktree listing must show no sibling on
	// the generated branch, or the run refuses with every ref, index and work
	// tree unchanged.
	let changedPaths: readonly string[];
	let restoredBytes: readonly string[];
	let discardedRef: string | null = null;
	const coordination = acquireWorkspaceRepositoryLock(tree, `generated ref refs/heads/${branch}`, config.workspace?.record.id);
	try {
		assertGeneratedRefExclusive(tree, `refs/heads/${branch}`);
		// The discard's own precondition (the D6 discipline): the set the guard
		// judged droppable must still be the set present, or a commit that
		// appeared in between would be buried by the very rebuild asked to drop
		// only the named work. Checked before any ref or worktree byte moves.
		if (discard !== null) {
			assertDiscardSetHeld(discard, foreignCommits(tree, effectiveRootForDrift, branch));
			// The consumed ref goes FIRST - before the rebuild makes the commits
			// unreachable from HEAD - because here it is the only keeper: unlike
			// `save`, nothing was replayed into patchset, so a crash before this
			// write would leave the dropped line reachable from the reflog alone,
			// the exact defect this campaign exists to remove. `save` writes the
			// same ref after its rebuild for the opposite reason: the patchset is
			// already the keeper there and the ref is diagnostics
			// (PROP-006 ##CONSUMED-REFS). A ref left by an unfinished discard
			// points at commits still on HEAD - "a discard was started and did
			// not finish" - which loses nothing and names itself.
			discardedRef = writeConsumedRef(tree, discard.head);
		}
		// The working-tree half of the sacrifice (##CMD-LOAD-DISCARD-WORKTREE),
		// by name and only by name: every planned path goes back to the tip this
		// tree stands on, before the delta of this run is laid over it, so the
		// file ends at the pin plus the delta. Doing it here rather than leaving
		// it to the rebuild is what makes the discard match the plan one for
		// one - the rebuild rewrites whatever else differs from the new tip, and
		// no path it touches was ever announced as dropped.
		if (discardedPaths.length > 0) {
			restoreToTip(tree, discardedPaths, planChildRepos);
		}
		// No worktree byte changes before the exclusivity proof. In particular,
		// --fresh cleanup used to delete user untracked files and only then learn
		// that a sibling held the generated branch.
		if (options.fresh) {
			const extraWhitelist = options.type.layout.extraCleanupWhitelist?.(tree) ?? [];
			cleaned = cleanUntracked(
				tree,
				roots,
				conventions,
				config.workspace?.record,
				options.type.layout.protectNestedGitRepos === true,
				extraWhitelist
			);
			out.info(`fresh: removed ${cleaned} untracked path(s), kept everything the cleanup whitelist protects`);
		}
		// Checkout patched child repositories deepest-first BEFORE moving `src`,
		// so `src`'s gitlink entries already match each child's HEAD.
		const childCheckout =
			built.children.length === 0
				? { changedPaths: [] as readonly string[], restoredBytes: [] as readonly string[] }
				: checkoutBuiltSubrepos({
						children: built.children,
						branch,
						deltaFingerprint: fingerprint,
						patchSetCommit: built.patchSetCommit,
						out,
						updateRef,
						moveWorkTree
					});
		updateRef(tree, branch, built.top);
		const rootChanged = moveWorkTree(tree, branch, isMultiRepoType(options.type) || built.children.length > 0);
		changedPaths = [...rootChanged, ...childCheckout.changedPaths];
		// What the checkout of the move converted gets the patch set's bytes back
		// (##WORKTREE-DELTA-BYTES). Use `prebuiltPlan` (not `built.rootPlan`) so
		// dev-channel overlay targets whose bytes still sit at the pin are healed too.
		const rootRestorePlan =
			built.children.length === 0
				? prebuiltPlan
				: prebuiltPlan.filter((artifact) => !routeTargetPath(tree, artifact.target, planChildRepos).isChild);
		const rootRestored = restoreDeltaBytesOf(tree, rootRestorePlan, out);
		restoredBytes = [...rootRestored, ...childCheckout.restoredBytes];
	} catch (error) {
		if (isCkError(error) && error.code === 'WORKTREE-REF-SHARED') {
			out.addError(error.toPayload());
			return result('unfit', 2, { branch });
		}
		throw error;
	} finally {
		coordination.release();
	}
	options.checkpoint?.('worktree-moved');
	// Said only once the discard is a completed fact: HEAD has moved off the
	// dropped line, and the ref written before the rebuild is what keeps that
	// line diagnosable.
	if (discard !== null && discardedRef !== null) {
		const first = discard.commits[0]?.sha.slice(0, 8) ?? discard.head.slice(0, 8);
		const last = discard.commits[discard.commits.length - 1]?.sha.slice(0, 8) ?? first;
		out.info(`discarded ${discard.commits.length} commit(s): ${first}..${last}; kept as ${discardedRef}`);
	}
	// The working-tree half has no keeper and needs none: the bytes were an
	// artifact of a build, and the summary counts what the plan named.
	if (discardedPaths.length > 0) {
		out.info(`discarded ${discardedPaths.length} working-tree edit(s)`);
	}

	// 10. Own code, dev overlay, exclude, hook, mark, cache.
	const own = syncAllOwnCode(patchesDir, tree, roots);
	// ##OWN-EXTENSION-UNIT: the second pair of own roots, mirrored on the same
	// terms and in the same step, so the materialized extensions and the own root
	// are never half a load apart.
	const loadMaterializer = materializerOf(options.type);
	reportOwnExtensions(
		out,
		loadMaterializer === null ? NO_OWN_EXTENSIONS : syncOwnExtensions(loadMaterializer, patchesDir, tree, declaredOwnExtensions(patchesDir))
	);
	// The two channels of the config-overlay layer are alternatives, not layers
	// on top of each other: when the targets are materialized into the branch,
	// the dev-channel file has nothing left to say.
	if (!materializeOverlays) {
		writeDevChannel(options.type, tree, overlays, context, localPinSha, warn);
	}
	writeExcludePlan(excludePlan, undefined, config.workspace?.record.id);
	const changedInputTargets = changedPaths.filter((path) => inputPaths.some((dir) => path === dir || path.startsWith(`${dir}/`)));
	const inputs = deliveringInputs
		? deliverInputs({ workspace: config.workspace, treeDir: tree, produced: producedInputs, out })
		: !committingInputs && changedInputTargets.length > 0
			? restoreDeliveredInputs(tree, changedInputTargets, out)
			: [];
	const bundles = deliveringInputs
		? provisionBundles({
				type: options.type,
				config,
				patchesDir,
				treeDir: tree,
				context,
				out,
				mode: 'load',
				...(options.offline === true ? { offline: true } : {})
			})
		: [];
	writeTreeHook(tree, branch, out);
	// The own state is recorded after the copy, when both sides are identical by
	// construction: that is what makes the map usable as "who moved" evidence.
	// The artifact map and the patchset commit join it here (##TREE-MARK): the
	// map is the delta this load materialized outside delta/own/ (one traversal
	// with the fingerprint of step 3), the commit is exactly what the built
	// commits carry in their trailer - `save` reads both back before it writes
	// anything (##PATCHSET-MOVED-RULE, ##LINEAGE-CHECK).
	const ownState = ownMarkState(patchesDir, roots);
	writeTreeMark(
		tree,
		{
			codkitTreeMark: TREE_MARK_SCHEMA_VERSION,
			pinSha: localPinSha,
			deltaFingerprint: fingerprint,
			branchTip: built.top,
			ownFingerprint: ownState.ownFingerprint,
			ownFiles: ownState.ownFiles,
			...(ownState.ownRootFiles === undefined ? {} : { ownRootFiles: ownState.ownRootFiles }),
			artifacts: deltaArtifactMap(deltaState.files),
			patchSetCommit: built.patchSetCommit,
			...(Object.keys(built.markSubrepos).length === 0 ? {} : { subrepos: built.markSubrepos }),
			...(ensuredBase.rootTip === null ? {} : { upstreamBaseSha: ensuredBase.rootTip })
		},
		(text) => {
			out.warn(text, 'MARK-RO');
		}
	);
	options.checkpoint?.('mark-written');
	writeTreeCache(patchesDir, id, {
		codkitTreeCache: TREE_CACHE_SCHEMA_VERSION,
		treePath: tree,
		treeRepoAnchor: resolvedPin?.localAnchor ?? config.upstreamAnchorCommit,
		pinSha: localPinSha,
		deltaFingerprint: fingerprint,
		branchTip: built.top,
		updatedAt: new Date().toISOString(),
		...(ensuredBase.rootTip === null ? {} : { upstreamBaseSha: ensuredBase.rootTip })
	});
	if (completedRebase !== null) {
		const builtTree = runGit({ args: ['rev-parse', '--verify', `${built.top}^{tree}`], cwd: tree });
		const treeSha = builtTree.stdout.trim();
		if (builtTree.status !== 0 || !/^[0-9a-f]{40}$/.test(treeSha)) {
			throw ckError('ARTIFACT-BROKEN', 'cannot verify generated tree while consuming completed rebase receipt');
		}
		finishCompletedRebaseMoveSync(patchesDir, tree, completedRebase.desiredTree, treeSha);
	}

	out.info(`applied ${plan.length} artifact(s) on ${branch} at ${built.top.slice(0, 8)}`);
	out.info(`updated ${changedPaths.length} file(s) in the work tree`);
	reportOwn(out, own);
	return result('applied', 0, {
		branch,
		branchTip: built.top,
		artifacts: plan.length,
		own,
		cleaned,
		changedPaths,
		nonPatchTargets: saveMaterializationTargets(prebuiltPlan, generatedOwnPathsOf(ownershipEvidence), [
			...changedInputTargets,
			...built.prunedTargets
		]),
		generatedOwnPaths: generatedBranch ? generatedOwnPathsOf(ownershipEvidence) : [],
		...(Object.keys(built.subrepoTips).length === 0 ? {} : { subrepoTips: built.subrepoTips }),
		discarded: discard === null ? [] : discard.commits.map((commit) => commit.sha),
		discardedRef,
		discardedPaths,
		fastPathReason: verdict.reason,
		restoredBytes,
		inputs,
		bundles
	});
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

function buildPlan(
	patchesDir: string,
	conventions: Conventions,
	overlays: readonly Overlay[],
	onWarn: (text: string) => void
): readonly Artifact[] {
	const artifacts: Artifact[] = [];
	for (const name of listPatchFiles(patchesDir)) {
		const artifactPath = `${PATCHES_DIR}/${name}`;
		const patch = decodeTextArtifact(readFileSync(join(patchesDir, ...PATCHES_DIR.split('/'), name)), conventions, artifactPath);
		artifacts.push({ kind: 'patch', id: patch.header.id, target: patch.targetPath, artifactPath, patch });
	}
	artifacts.push(...overlayArtifacts(overlays));
	const map = loadResourceMap(patchesDir);
	if (map !== null) {
		if (!map.wasSorted) {
			// The order of the file is part of its review value; applying it is
			// still deterministic, because it is sorted on read.
			onWarn(`${RESOURCE_MAP_PATH}: entries are not sorted by target; they are applied in target order anyway`);
		}
		for (const entry of map.entries) {
			artifacts.push({ kind: 'resource', id: entry.id, target: entry.target, artifactPath: entry.source, entry });
		}
	}
	for (const entry of materializedRemovals(loadRemoved(patchesDir).entries)) {
		artifacts.push({ kind: 'removed', id: entry.id, target: entry.target, artifactPath: REMOVED_PATH, entry });
	}
	return artifacts;
}

/**
 * One artifact per overlay target, in target order. Several overlay files may
 * name one target - the layer composes them - and they then share a commit,
 * because the commit is the target file, not the artifact that changed it.
 */
function overlayArtifacts(overlays: readonly Overlay[]): readonly OverlayArtifact[] {
	const byTarget = new Map<string, Overlay[]>();
	for (const overlay of overlays) {
		const bucket = byTarget.get(overlay.target);
		if (bucket === undefined) {
			byTarget.set(overlay.target, [overlay]);
			continue;
		}
		bucket.push(overlay);
	}
	const targets = [...byTarget.keys()].sort((left, right) => Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8')));
	return targets.map((target) => {
		const group = byTarget.get(target) ?? [];
		return {
			kind: 'overlay',
			id: group[0]?.id ?? target,
			target,
			artifactPath: group[0]?.artifactPath ?? `${OVERLAYS_DIR}/${target}`,
			overlays: group
		};
	});
}

/**
 * The known-state classifier `load --fresh` hands the drift guard
 * (##OVERLAY-KNOWN-MATERIALIZATION). A tracked path passes only when its bytes
 * are exactly the strict composition of every configured overlay that names it,
 * over the clean pin file, at the context this run materializes with - the bytes
 * `overlay apply` writes for packaging. Recognized paths are collected, so the
 * run can say which bytes it is about to replace.
 *
 * Any surprise while answering (unreadable base, unsafe target path) becomes a
 * false answer: the classifier may only narrow dirt, never weaken the guard, and
 * the drift check of step 2 has already read the same pin base for every overlay
 * that could reach here.
 */
export function overlayMaterializationClassifier(
	overlays: readonly Overlay[],
	treeDir: string,
	pinSha: string,
	context: OverlayVarContext,
	recognized: string[]
): (path: string) => boolean {
	const byTarget = new Map<string, readonly Overlay[]>();
	for (const artifact of overlayArtifacts(overlays)) {
		byTarget.set(artifact.target, artifact.overlays);
	}
	return (path) => {
		const group = byTarget.get(path);
		if (group === undefined) {
			return false;
		}
		try {
			if (!isExactOverlayMaterialization(group, treeDir, pinSha, context)) {
				return false;
			}
		} catch {
			return false;
		}
		recognized.push(path);
		return true;
	};
}

/**
 * Which targets of a plan come from a layer other than the patch layer. Every
 * such target is a file the tree receives from patchset without anyone editing it
 * in the tree, which is exactly what makes it explainable when a rebuild has to
 * write it (see the assertion of `save`, PROP-008 sec. 4).
 */
function nonPatchTargets(plan: readonly Artifact[]): readonly string[] {
	return [...new Set(plan.filter((artifact) => artifact.kind !== 'patch').map((artifact) => artifact.target))];
}

function saveMaterializationTargets(
	plan: readonly Artifact[],
	ownTargets: readonly string[],
	inputTargets: readonly string[] = []
): readonly string[] {
	return [...new Set([...nonPatchTargets(plan), ...ownTargets, ...inputTargets])];
}

function layerTargets(plan: readonly Artifact[]): readonly GeneratedLayerTarget[] {
	return plan.map((artifact) => {
		if (artifact.kind === 'patch') {
			let expected: string;
			try {
				expected = `${PATCHES_DIR}/${encodePatchName(artifact.target)}`;
			} catch {
				throw ckError(
					'ARTIFACT-BROKEN',
					`${artifact.artifactPath}: patch target cannot be represented by the canonical artifact encoding: ${artifact.target}`,
					'move the intervention to an encodable repository path',
					artifact.artifactPath
				);
			}
			if (artifact.artifactPath !== expected) {
				throw ckError(
					'ARTIFACT-BROKEN',
					`${artifact.artifactPath}: patch file name does not canonically encode target ${artifact.target}; expected ${expected}`,
					'rename the artifact to the canonical encoded target name',
					artifact.artifactPath
				);
			}
			return { layer: artifact.kind, target: toPosix(artifact.target), artifactPaths: [artifact.artifactPath], ids: [artifact.id] };
		}
		if (artifact.kind === 'overlay') {
			return {
				layer: artifact.kind,
				target: toPosix(artifact.target),
				artifactPaths: artifact.overlays.map((overlay) => overlay.artifactPath),
				ids: artifact.overlays.map((overlay) => overlay.id)
			};
		}
		if (artifact.kind === 'removed') {
			return {
				layer: 'removed',
				target: toPosix(artifact.target),
				artifactPaths: [artifact.artifactPath],
				ids: [artifact.id],
				isDirectory: artifact.entry.kind === 'directory'
			};
		}
		return { layer: artifact.kind, target: toPosix(artifact.target), artifactPaths: [artifact.artifactPath], ids: [artifact.id] };
	});
}

/**
 * ##WORKTREE-DELTA-BYTES over every target the delta names - of its patches,
 * its overlays and its resource entries - announcing the files it rewrote.
 */
function restoreDeltaBytesOf(
	treeDir: string,
	plan: readonly Artifact[],
	out: Output,
	childRepos: readonly string[] = []
): readonly string[] {
	const targets = plan.filter((artifact) => artifact.kind !== 'removed').map((artifact) => toPosix(artifact.target));
	const restored = childRepos.length === 0 ? restoreDeltaBytes(treeDir, targets) : restoreMultiRepoDeltaBytes(treeDir, targets, childRepos);
	if (restored.length > 0) {
		out.info(`restored the bytes of ${restored.length} file(s) the delta writes: ${restored.join(', ')}`);
	}
	return restored;
}

function warnFrom(out: Output): (text: string) => void {
	return (text) => out.warn(text);
}

/** Patch file names, sorted by their UTF-8 bytes so the order is locale-free. */
function listPatchFiles(patchesDir: string): readonly string[] {
	let names: string[];
	try {
		names = readdirSync(join(patchesDir, ...PATCHES_DIR.split('/')));
	} catch {
		return [];
	}
	return names
		.filter((name) => name.endsWith(PATCH_FILE_SUFFIX))
		.sort((left, right) => Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8')));
}

// ---------------------------------------------------------------------------
// Building the generated branch
// ---------------------------------------------------------------------------

type BuildOutcome = {
	readonly top: string;
	readonly pinDateIso: string;
	readonly patchSetCommit: string;
	readonly prunedTargets: readonly string[];
	readonly rootPlan: readonly Artifact[];
	readonly children: readonly BuiltChildRepo[];
	readonly subrepoTips: Readonly<Record<string, string>>;
	readonly markSubrepos: Readonly<Record<string, SubrepoMarkEntry>>;
};

function buildBranch(
	options: SyncEngineOptions,
	plan: readonly Artifact[],
	context: OverlayVarContext,
	id: string,
	inputs: readonly ProducedInput[] = [],
	upstreamBase?: UpstreamBaseState
): BuildOutcome {
	const { patchesDir, config, out } = options;
	const tree = options.resolution.path;
	const resolvedPin = resolveTreePin(tree, config);
	const localPinSha = resolvedPin?.localSha ?? config.pin.sha;
	const effectiveRootPin = upstreamBase?.active && upstreamBase.rootTip !== null ? upstreamBase.rootTip : localPinSha;
	const effectiveChildPins = upstreamBase?.active ? effectiveChildPinMap(upstreamBase) : undefined;
	const extraBaseRepos = upstreamBase?.active ? [...upstreamBase.touchedChildRepos, ...upstreamBase.externalRepos] : [];
	const roots = ownedRootsOf(options.type, config.typeConfig, { treeDir: tree, pinSha: localPinSha });
	assertGeneratedTargetOwnership(patchesDir, options.type, roots, layerTargets(plan));
	const pinDateIso = context.buildDate;
	const patchSetCommit = context.patchSetCommit;
	const subrepos = buildSubrepoBranches({
		treeDir: tree,
		patchesDir,
		config,
		type: options.type,
		localPinSha,
		pinDateIso,
		patchSetCommit,
		plan,
		context,
		commitMessage: (artifact) => commitMessage(artifact as Artifact, config, patchSetCommit, resolvedPin),
		out,
		verbose: options.verbose,
		...(effectiveChildPins === undefined ? {} : { effectiveChildBaseShas: effectiveChildPins }),
		...(upstreamBase?.active ? { externalRepos: upstreamBase.externalRepos } : {}),
		...(extraBaseRepos.length === 0 ? {} : { extraChildRepos: extraBaseRepos })
	});
	const rootPlan = subrepos.rootArtifacts as readonly Artifact[];
	const pinEntries = readTreeEntries(tree, effectiveRootPin);
	const pinBlobs = readBlobs(
		tree,
		rootPlan.flatMap((artifact) => {
			if (artifact.kind === 'resource' || artifact.kind === 'removed' || (artifact.kind === 'patch' && artifact.patch.isAddFile)) return [];
			const entry = pinEntries.get(toPosix(artifact.target));
			return entry === undefined ? [] : [entry.oid];
		})
	);
	const existingPaths = new Set([...pinEntries].filter(([, entry]) => entry.mode !== '040000').map(([path]) => path));
	const prunedTargets: string[] = [...subrepos.children.flatMap((child) => child.prunedTargets)];
	const commits: HistoryCommit[] = [];
	const labels: string[] = [];
	let ownCommitted = false;
	const appendOwn = (): void => {
		const own = generatedOwnCommit({
			patchesDir,
			type: options.type,
			existingPaths,
			roots,
			pinTag: config.pin.tag ?? '',
			pinSha: config.pin.sha,
			patchSetCommit,
			omitLicenceNotice: options.omitLicenceNotice === true,
			...(options.generatedModeSource === undefined ? {} : { modeSource: options.generatedModeSource })
		});
		ownCommitted = true;
		if (own === null) {
			if (options.verbose) out.diag('  own empty; commit skipped');
			return;
		}
		commits.push(own);
		labels.push(`own ${own.changes.filter((change) => !('remove' in change)).length} file(s)`);
	};
	for (const artifact of rootPlan) {
		if (options.generatedBranch === true && !ownCommitted && artifact.kind !== 'patch') appendOwn();
		if (artifact.kind === 'removed') {
			const pruned = expandRemovedTargets([artifact.entry], existingPaths);
			if (pruned.length === 0) {
				throw ckError(
					'ARTIFACT-BROKEN',
					`${artifact.id}: materialized removal target ${artifact.target} matched no file at pin ${pinKey(config.pin)}`,
					'remove the stale entry from delta/removed.json or update its target path',
					artifact.artifactPath
				);
			}
			commits.push({
				message: commitMessage(artifact, config, patchSetCommit, resolvedPin),
				changes: pruned.map((prunedPath) => ({ path: prunedPath, remove: true as const }))
			});
			for (const prunedPath of pruned) {
				existingPaths.delete(prunedPath);
				prunedTargets.push(prunedPath);
			}
			labels.push(`${artifact.id} prune ${artifact.target} (${pruned.length} file(s))`);
			continue;
		}
		const path = toPosix(artifact.target);
		const bytes = materializeArtifact(artifact, options, context, effectiveRootPin, pinEntries, pinBlobs);
		commits.push({
			message: commitMessage(artifact, config, patchSetCommit, resolvedPin),
			changes: [{ path, mode: pinEntries.get(path)?.mode ?? '100644', bytes }]
		});
		existingPaths.add(path);
		labels.push(`${artifact.id} ${artifact.target}`);
	}
	if (options.generatedBranch === true && !ownCommitted) appendOwn();
	const rootGitlinkChanges = subrepos.rootGitlinkUpdates.filter((update) => pinEntries.get(update.path)?.mode === '160000');
	if (rootGitlinkChanges.length > 0) {
		commits.push(gitlinkUpdateCommit(rootGitlinkChanges, config, patchSetCommit));
		labels.push(`subrepo gitlinks (${rootGitlinkChanges.length})`);
	}
	const shas = writeHistory({
		treeDir: tree,
		parent: effectiveRootPin,
		dateIso: pinDateIso,
		authorName: COMMIT_AUTHOR_NAME,
		authorEmail: COMMIT_AUTHOR_EMAIL,
		commits
	});
	if (options.verbose) shas.forEach((sha, index) => out.diag(`  ${labels[index] ?? ''} -> ${sha.slice(0, 8)}`));
	let parent = shas.at(-1) ?? effectiveRootPin;
	if (inputs.length > 0) {
		const scratch = join(patchesDir, '.codkit', 'tmp');
		mkdirSync(scratch, { recursive: true });
		const indexFile = join(scratch, `${id}.index`);
		rmSync(indexFile, { force: true });
		const indexEnv: GitEnv = { GIT_INDEX_FILE: indexFile };
		const commitEnv: GitEnv = {
			...indexEnv,
			GIT_AUTHOR_DATE: pinDateIso,
			GIT_COMMITTER_DATE: pinDateIso,
			GIT_AUTHOR_NAME: COMMIT_AUTHOR_NAME,
			GIT_COMMITTER_NAME: COMMIT_AUTHOR_NAME,
			GIT_AUTHOR_EMAIL: COMMIT_AUTHOR_EMAIL,
			GIT_COMMITTER_EMAIL: COMMIT_AUTHOR_EMAIL
		};
		try {
			gitOk(
				{ args: ['read-tree', parent], cwd: tree, env: indexEnv },
				{ code: 'ARTIFACT-BROKEN', message: 'cannot read the generated tree for inputs' }
			);
			options.branchCheckpoint?.('scratch-written');
			parent = appendInputCommits({
				treeDir: tree,
				indexEnv,
				commitEnv,
				parent,
				produced: inputs,
				patchSetCommit,
				pinTag: config.pin.tag ?? '',
				pinSha: config.pin.sha
			});
		} finally {
			rmSync(indexFile, { force: true });
			if (config.workspace !== undefined) {
				try {
					rmdirSync(scratch);
				} catch (error) {
					if (
						error instanceof Error &&
						'code' in error &&
						(error.code === 'ENOENT' || error.code === 'ENOTEMPTY' || error.code === 'EEXIST')
					) {
						// Another scratch user or caller data remains; do not remove it.
					} else out.warn(`workspace temporary directory was retained: ${scratch}`);
				}
			}
		}
	}
	return {
		top: parent,
		pinDateIso,
		patchSetCommit,
		prunedTargets,
		rootPlan,
		children: subrepos.children,
		subrepoTips: subrepos.subrepoTips,
		markSubrepos: subrepos.markSubrepos
	};
}

export type AppliedTipOptions = {
	/** The state of patchset to apply; a scratch checkout of a ref is a legal one. */
	readonly patchesDir: string;
	readonly resolution: ForkDirResolution;
	/** The config of THAT state of patchset: its pin is the base of the commits. */
	readonly config: CodkitConfig;
	/** The project type of the patch set. */
	readonly type: ProjectType;
	readonly out: Output;
	readonly verbose?: boolean;
	readonly materializeOverlays?: boolean;
	readonly generatedBranch?: boolean;
	/** Exact patchset commit represented by a non-repository scratch checkout. */
	readonly patchSetCommit?: string;
	/** Repository that owns patchSetCommit when patchesDir is a scratch export. */
	readonly patchesRepositoryRoot?: string;
	/**
	 * Build a release snapshot: the codkit licence notice stays out of the own
	 * commit and out of the history fingerprint. Only `publish` sets it
	 * (PROP-014 ##STD-NOTICE-RELEASE-EXCLUSION); `ci`, `load` and the cycle carry
	 * the notice like any other own file.
	 */
	readonly omitLicenceNotice?: boolean;
};

/**
 * Build the generated commits of one state of patchset and return their tip,
 * without touching the work tree, any ref, the mark or the cache.
 *
 * `ci --effective-diff` needs it (PROP-011 sec. 6, the effective-diff rule): the diff a
 * reviewer reads is `git diff <base-top> <pr-top>` inside the tree, so the tip of
 * the base state has to exist as objects of that tree - and building it must not
 * disturb the tree that the run has just brought to the PR state. Everything the
 * commits are made of comes from git objects and from the given patchset root, so
 * the only changes to the tree repository are new Git objects.
 */
export function buildAppliedTips(options: AppliedTipOptions): {
	readonly tip: string;
	readonly subrepoTips: Readonly<Record<string, string>>;
} {
	const tree = options.resolution.path;
	const engine: SyncEngineOptions = {
		patchesDir: options.patchesDir,
		resolution: options.resolution,
		config: options.config,
		type: options.type,
		out: options.out,
		fresh: false,
		dryRun: false,
		verbose: options.verbose === true,
		materializeOverlays: options.materializeOverlays === true,
		generatedBranch: options.generatedBranch === true,
		omitLicenceNotice: options.omitLicenceNotice === true,
		...(options.patchSetCommit === undefined ? {} : { patchSetCommit: options.patchSetCommit }),
		...(options.patchesRepositoryRoot === undefined || options.patchSetCommit === undefined
			? {}
			: { generatedModeSource: { repositoryRoot: options.patchesRepositoryRoot, ref: options.patchSetCommit } })
	};
	const warn = (text: string): void => {
		options.out.warn(text);
	};
	const conventions = loadConventions(options.type, options.patchesDir);
	const overlays =
		options.generatedBranch === true || options.materializeOverlays === true ? loadOverlays(options.patchesDir, options.type) : [];
	const plan = buildPlan(options.patchesDir, conventions, overlays, warn);
	const localPinSha = localPinShaOf(tree, options.config);
	assertGeneratedTargetOwnership(
		options.patchesDir,
		options.type,
		ownedRootsOf(options.type, options.config.typeConfig, { treeDir: tree, pinSha: localPinSha }),
		layerTargets(plan),
		options.omitLicenceNotice === true
	);
	const context = overlayVarContext(
		options.config,
		pinCommitDate(tree, localPinSha),
		options.patchSetCommit ?? patchSetCommitId(options.patchesDir)
	);
	const historicalBase = ensureUpstreamBase({
		treeDir: tree,
		rawPinSha: localPinSha,
		type: options.type,
		writeStamp: false,
		onWarn: warn
	});
	const built = buildBranch(engine, plan, context, treeId(tree), [], historicalBase);
	return { tip: built.top, subrepoTips: built.subrepoTips };
}

export function buildAppliedTip(options: AppliedTipOptions): string {
	return buildAppliedTips(options).tip;
}

/** Complete object-only tip for CI today and publish later. */
export function buildGeneratedTip(options: Omit<AppliedTipOptions, 'materializeOverlays' | 'generatedBranch'>): string {
	return buildAppliedTip({ ...options, generatedBranch: true });
}

/** Complete object-only root and sub-repository tips for multi-repo effective diffs. */
export function buildGeneratedTips(options: Omit<AppliedTipOptions, 'materializeOverlays' | 'generatedBranch'>): {
	readonly tip: string;
	readonly subrepoTips: Readonly<Record<string, string>>;
} {
	return buildAppliedTips({ ...options, generatedBranch: true });
}

/** Materialize bytes from the pin without hashing or staging each file separately. */
function materializeArtifact(
	artifact: Exclude<Artifact, RemovedArtifact>,
	options: SyncEngineOptions,
	context: OverlayVarContext,
	localPinSha: string,
	pinEntries: ReadonlyMap<string, TreeEntry>,
	pinBlobs: ReadonlyMap<string, Uint8Array>
): Uint8Array {
	const tree = options.resolution.path;
	if (artifact.kind === 'resource') {
		// Retain the established diagnostic for a missing target.
		if (!pinEntries.has(toPosix(artifact.target))) assertTargetAtPin(tree, localPinSha, artifact.entry);
		return readFileSync(resourceSourcePath(options.patchesDir, artifact.entry));
	}
	const pinBytes = pinBlobs.get(pinEntries.get(toPosix(artifact.target))?.oid ?? '');
	if (artifact.kind === 'overlay') return renderOverlayTarget(artifact.overlays, tree, localPinSha, context, pinBytes).bytes;
	return applyPatchAtPin(artifact, options, localPinSha, pinBytes);
}

/**
 * A codkit patch is regenerated against its own pin, so it must apply with
 * exact context. When it does not, the artifact is broken - not the tree.
 */
function applyPatchAtPin(artifact: PatchArtifact, options: SyncEngineOptions, localPinSha: string, pinBytes?: Uint8Array): Uint8Array {
	const tree = options.resolution.path;
	let base: Uint8Array = new Uint8Array(0);
	if (!artifact.patch.isAddFile) {
		const shown =
			pinBytes === undefined
				? runGit({ args: ['show', `${localPinSha}:${toPosix(artifact.target)}`], cwd: tree })
				: { status: 0, stdout: Buffer.from(pinBytes).toString('utf8') };
		if (shown.status !== 0) {
			throw ckError(
				'ARTIFACT-BROKEN',
				`${artifact.artifactPath}: ${artifact.target} does not exist at pin ${pinKey(options.config.pin)}`,
				'regenerate the patch against the current pin with codkit save, or resolve it in an upgrade cycle',
				artifact.artifactPath
			);
		}
		base = encodeUtf8(shown.stdout);
	}
	try {
		return applyUnified(base, artifact.patch);
	} catch (error) {
		if (isCkError(error)) {
			throw ckError('ARTIFACT-BROKEN', `${artifact.artifactPath}: ${error.message}`, error.hint, artifact.artifactPath, error.line);
		}
		throw error;
	}
}

function commitMessage(artifact: Artifact, config: CodkitConfig, patchSetCommit: string, resolvedPin?: ResolvedTreePin | null): string {
	// One Codkit-Artifact trailer per artifact that shaped the commit: an overlay
	// target composed from two overlay files names both of them.
	const ids = artifact.kind === 'overlay' ? artifact.overlays.map((overlay) => overlay.id) : [artifact.id];
	const lines = [
		`codkit: ${artifact.id} ${artifact.target}`,
		'',
		...ids.map((id) => `Codkit-Artifact: ${id}`),
		`Codkit-Patchset-Commit: ${patchSetCommit}`,
		`Codkit-Upstream-Pin: ${pinKey(config.pin)}@${config.pin.sha}`
	];
	if (resolvedPin?.mode === 'hydrated-mirror') {
		lines.push(`Codkit-Local-Pin: ${resolvedPin.localSha}`);
	}
	return lines.join('\n');
}

/** Commit date of the pin, ISO-8601; the date every generated commit carries. */
export function pinCommitDate(treeDir: string, pinSha: string): string {
	const result = gitOk(
		{ args: ['log', '-1', '--format=%cI', pinSha], cwd: treeDir },
		{ code: 'PIN-UNREACHABLE', message: `cannot read the commit date of pin ${pinSha}`, hint: 'the pin must be present in the fork tree' }
	);
	return result.stdout.trim();
}

/**
 * What patchset looked like when this branch was generated. A patchset checkout with
 * uncommitted work cannot be named by a sha, and says so.
 */
export function patchSetCommitId(patchesDir: string): string {
	const head = runGit({ args: ['rev-parse', 'HEAD'], cwd: patchesDir });
	if (head.status !== 0) {
		return 'none';
	}
	const status = runGit({ args: ['status', '--porcelain'], cwd: patchesDir });
	if (status.status === 0) {
		// .codkit/ is codkit's own scratch state, not content of the repository.
		const dirty = porcelainPaths(status.stdout).some((path) => !path.startsWith('.codkit/'));
		if (dirty) {
			return 'dirty';
		}
	}
	return head.stdout.trim();
}

// ---------------------------------------------------------------------------
// Moving the work tree
// ---------------------------------------------------------------------------

function updateRef(treeDir: string, branch: string, top: string): void {
	gitOk(
		{ args: ['update-ref', `refs/heads/${branch}`, top], cwd: treeDir },
		{ code: 'ARTIFACT-BROKEN', message: `cannot update refs/heads/${branch}`, hint: 'check that the fork tree is writable' }
	);
	gitOk(
		{ args: ['symbolic-ref', 'HEAD', `refs/heads/${branch}`], cwd: treeDir },
		{ code: 'ARTIFACT-BROKEN', message: `cannot point HEAD at ${branch}`, hint: 'check that the fork tree is writable' }
	);
}

/**
 * Move the work tree onto the new tip in three steps, rewriting only the files
 * that actually differ (##MTIME-DISCIPLINE): remove what the tip does not have,
 * bring the index in line with the tip, and check out what is left. Returns the
 * paths that were touched.
 *
 * Paths that exist in the work tree but not at the tip are removed: they belong
 * to a different upstream state, and the guard has already proved there is no
 * unsaved work in them.
 */
function moveWorkTree(treeDir: string, branch: string, ignoreSubmodules = false): readonly string[] {
	// 1. Paths the tree has and the new tip does not. They are removed first,
	// while the index still remembers that git tracks them.
	const drop = diffAgainstHead(treeDir, branch, ignoreSubmodules)
		.filter((entry) => entry.status.startsWith('A'))
		.map((entry) => entry.path);
	for (const batch of batches(drop)) {
		gitOk(
			{ args: ['rm', '--quiet', '--force', '--ignore-unmatch', '--', ...batch], cwd: treeDir },
			{
				code: 'ARTIFACT-BROKEN',
				message: `cannot remove ${batch.length} path(s) that do not exist at ${branch}`,
				hint: 're-run with --verbose'
			}
		);
	}

	// 2. Make the index agree with the new tip without touching a single file.
	// Moving HEAD leaves the index describing the previous tip, and a stale
	// index makes `git status` report content that is in fact identical - which
	// the drift guard would then read as unextracted work. `git reset` on named
	// paths rewrites index entries only, so no mtime moves.
	reconcileIndex(treeDir, branch);

	// 3. Now the difference is a real difference of content: rewrite exactly
	// those files (##MTIME-DISCIPLINE).
	const restore = diffAgainstHead(treeDir, branch, ignoreSubmodules).map((entry) => entry.path);
	for (const batch of batches(restore)) {
		gitOk(
			{ args: ['checkout', 'HEAD', '--', ...batch], cwd: treeDir },
			{ code: 'ARTIFACT-BROKEN', message: `cannot check out ${batch.length} path(s) of ${branch}`, hint: 're-run with --verbose' }
		);
	}
	return [...restore, ...drop];
}

export function restoreToTip(treeDir: string, paths: readonly string[], childRepos: readonly string[] = []): void {
	if (childRepos.length === 0) {
		for (const batch of batches(paths)) {
			gitOk(
				{ args: ['checkout', 'HEAD', '--', ...batch], cwd: treeDir },
				{
					code: 'ARTIFACT-BROKEN',
					message: `cannot discard the working-tree edit of ${batch.length} path(s)`,
					hint: 're-run with --verbose'
				}
			);
		}
		return;
	}
	const grouped = new Map<string, { readonly dir: string; readonly inner: string[] }>();
	for (const target of paths) {
		const routed = routeTargetPath(treeDir, target, childRepos);
		const bucket = grouped.get(routed.repo) ?? { dir: routed.repoDir, inner: [] };
		bucket.inner.push(routed.innerPath);
		grouped.set(routed.repo, bucket);
	}
	for (const bucket of grouped.values()) {
		for (const batch of batches(bucket.inner)) {
			gitOk(
				{ args: ['checkout', 'HEAD', '--', ...batch], cwd: bucket.dir },
				{
					code: 'ARTIFACT-BROKEN',
					message: `cannot discard the working-tree edit of ${batch.length} path(s)`,
					hint: 're-run with --verbose'
				}
			);
		}
	}
}

type DiffEntry = { readonly status: string; readonly path: string };

/** `git diff --name-status HEAD`: the work tree against the current tip. */
function diffAgainstHead(treeDir: string, branch: string, ignoreSubmodules = false): readonly DiffEntry[] {
	const diff = gitOk(
		{
			args: ['diff', '--name-status', '--no-renames', '-z', ...(ignoreSubmodules ? ['--ignore-submodules=all'] : []), 'HEAD'],
			cwd: treeDir
		},
		{ code: 'ARTIFACT-BROKEN', message: `cannot compare the work tree with ${branch}`, hint: 're-run with --verbose' }
	);
	const entries: DiffEntry[] = [];
	const fields = diff.stdout.split('\0');
	for (let index = 0; index + 1 < fields.length; index += 2) {
		const status = fields[index];
		const path = fields[index + 1];
		if (status === undefined || path === undefined || path === '') {
			continue;
		}
		entries.push({ status, path });
	}
	return entries;
}

/** Index entries that disagree with HEAD, reset to HEAD. Files are not read. */
function reconcileIndex(treeDir: string, branch: string): void {
	const staged = gitOk(
		{ args: ['diff-index', '--cached', '--name-only', '-z', 'HEAD'], cwd: treeDir },
		{ code: 'ARTIFACT-BROKEN', message: `cannot compare the index with ${branch}`, hint: 're-run with --verbose' }
	);
	const paths = staged.stdout.split('\0').filter((path) => path !== '');
	for (const batch of batches(paths)) {
		gitOk(
			{ args: ['reset', '--quiet', 'HEAD', '--', ...batch], cwd: treeDir },
			{ code: 'ARTIFACT-BROKEN', message: `cannot bring the index of ${treeDir} in line with ${branch}`, hint: 're-run with --verbose' }
		);
	}
}

function* batches(paths: readonly string[]): Generator<readonly string[]> {
	for (let index = 0; index < paths.length; index += PATH_BATCH) {
		yield paths.slice(index, index + PATH_BATCH);
	}
}

// ---------------------------------------------------------------------------
// --fresh: cleaning untracked content by the whitelist
// ---------------------------------------------------------------------------

/**
 * PROP-011 ##CLEANUP-WHITELIST-CONTENT: `git clean -fdx` is not used. The list of
 * untracked paths (ignored ones included - that is where the build caches are)
 * minus the whitelist is what gets removed. Discipline: what is not on the list
 * goes away.
 */
export function cleanUntracked(
	treeDir: string,
	roots: readonly OwnedRoot[],
	conventions: Conventions,
	workspace?: WorkspaceRecord,
	protectNestedGitRepos = false,
	extraWhitelist: readonly string[] = []
): number {
	const effectiveWhitelist =
		extraWhitelist.length === 0 ? conventions.cleanupWhitelist : [...conventions.cleanupWhitelist, ...extraWhitelist];
	// File by file, never `--directory`: a collapsed directory entry would hide
	// whitelisted content nested inside an untracked one (a build output under an
	// untracked materialization root, for instance) and take it down with it.
	const ignoredExcludes = safeExcludeDirectoryPathspecs(treeDir, roots, effectiveWhitelist);
	const ignoredArgs =
		ignoredExcludes.length > 0
			? ['--others', '--ignored', '--exclude-standard', '-z', '--', '.', ...ignoredExcludes]
			: ['--others', '--ignored', '--exclude-standard', '-z'];
	const listed = new Set<string>([
		...listUntracked(treeDir, ['--others', '--exclude-standard', '-z']),
		...listUntracked(treeDir, ignoredArgs)
	]);
	const receipts = workspaceForkReceipt(treeDir, workspace);
	const emptied = new Set<string>();
	const nestedGitCache = new Map<string, boolean>();
	let removed = 0;

	for (const path of [...listed].sort()) {
		if (path === '' || path.startsWith('.git/') || receipts.includes(path)) {
			continue;
		}
		if (protectNestedGitRepos && isInsideNestedGitRepo(treeDir, path, nestedGitCache)) {
			continue;
		}
		// Own code is not litter: it is the materialization of the delta. What a
		// build wrote *inside* an owned directory is litter, though - the type
		// named those paths, and a fresh pass is exactly the run that removes
		// them (PROP-016 ##TYPE-AREA-LAYOUT).
		const owned = ownedRootOf(roots, path.endsWith('/') ? path.slice(0, -1) : path);
		if (owned !== null) {
			const relative = path.slice(owned.path.length + 1);
			if (relative === '' || !isBuildOutput(owned, relative)) {
				continue;
			}
			rmSync(join(treeDir, ...path.split('/')), { recursive: true, force: true });
			removed += 1;
			collectAncestors(path, emptied);
			continue;
		}
		if (matchesCleanupWhitelist(path, effectiveWhitelist)) {
			continue;
		}
		rmSync(join(treeDir, ...path.split('/')), { recursive: true, force: true });
		removed += 1;
		collectAncestors(path, emptied);
	}
	pruneEmptyDirectories(treeDir, emptied);
	return removed;
}

function safeExcludeDirectoryPathspecs(treeDir: string, roots: readonly OwnedRoot[], whitelist: readonly string[]): readonly string[] {
	const specs: string[] = [];
	const seen = new Set<string>();
	for (const pattern of whitelist) {
		if (!pattern.startsWith('/') || !pattern.endsWith('/')) {
			continue;
		}
		const dir = pattern.slice(1, -1);
		if (dir === '' || /[*?[\]\\]/.test(dir)) {
			continue;
		}
		const segments = dir.split('/');
		if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
			continue;
		}
		if (seen.has(dir)) {
			continue;
		}
		if (roots.some((root) => root.buildOutputs.length > 0 && (root.path === dir || root.path.startsWith(`${dir}/`)))) {
			continue;
		}
		try {
			if (!lstatSync(join(treeDir, ...segments)).isDirectory()) {
				continue;
			}
		} catch {
			continue;
		}
		seen.add(dir);
		specs.push(`:(top,literal,exclude)${dir}`);
	}
	return specs;
}

function isInsideNestedGitRepo(treeDir: string, relPath: string, cache: Map<string, boolean>): boolean {
	const isDirEntry = relPath.endsWith('/');
	const clean = isDirEntry ? relPath.slice(0, -1) : relPath;
	if (clean === '') {
		return false;
	}
	const segments = clean.split('/');
	const limit = isDirEntry ? segments.length : segments.length - 1;
	for (let count = 1; count <= limit; count += 1) {
		const dir = segments.slice(0, count).join('/');
		let hasGit = cache.get(dir);
		if (hasGit === undefined) {
			hasGit = hasNestedGitMarker(treeDir, segments.slice(0, count));
			cache.set(dir, hasGit);
		}
		if (hasGit) {
			return true;
		}
	}
	return false;
}

function hasNestedGitMarker(treeDir: string, dirSegments: readonly string[]): boolean {
	try {
		const stats = lstatSync(join(treeDir, ...dirSegments, '.git'));
		return stats.isDirectory() || stats.isFile();
	} catch {
		return false;
	}
}

function listUntracked(treeDir: string, args: readonly string[]): readonly string[] {
	const result = gitOk(
		{ args: ['ls-files', ...args], cwd: treeDir },
		{ code: 'ARTIFACT-BROKEN', message: `cannot list untracked paths in ${treeDir}`, hint: 're-run with --verbose' }
	);
	return result.stdout.split('\0').filter((path) => path !== '');
}

/**
 * The whitelist is read with the shared gitignore-style matcher of
 * conventions.json (##CLEANUP-WHITELIST-CONTENT). Kept as a named export because
 * the whitelist is what the tests and the callers talk about, not the matcher.
 */
export function matchesCleanupWhitelist(path: string, patterns: readonly string[]): boolean {
	return matchesPatternList(path, patterns);
}

function collectAncestors(relative: string, into: Set<string>): void {
	let at = relative.endsWith('/') ? relative.slice(0, -1) : relative;
	for (;;) {
		const slash = at.lastIndexOf('/');
		if (slash === -1) {
			return;
		}
		at = at.slice(0, slash);
		into.add(at);
	}
}

function pruneEmptyDirectories(root: string, candidates: ReadonlySet<string>): void {
	const ordered = [...candidates].sort((left, right) => right.split('/').length - left.split('/').length);
	for (const relative of ordered) {
		const absolute = join(root, ...relative.split('/'));
		try {
			if (statSync(absolute).isDirectory() && readdirSync(absolute).length === 0) {
				rmdirSync(absolute);
			}
		} catch {
			// Already gone, or not empty: nothing to report.
		}
	}
}

// ---------------------------------------------------------------------------
// Files codkit owns inside the tree
// ---------------------------------------------------------------------------

/**
 * Where this tree's own-directory exclusion lives. The managed block of the
 * shared `info/exclude` (the effective path, which is the common dir in a
 * linked worktree) is written only in a single-worktree repository; with
 * sibling worktrees the exclusion moves to the per-worktree file, so no
 * worktree's own paths are ever hidden in another
 * (PROP-005 ##OWN-EXCLUDED-LOCALLY).
 */
export type ExcludeCheckpoints = {
	readonly afterPlan?: () => void;
	readonly afterOpen?: () => void;
	readonly afterOwnedWrite?: () => void;
	readonly afterExtensionEnable?: () => void;
	readonly afterCoreSet?: () => void;
};

export function writeExclude(
	treeDir: string,
	roots: readonly OwnedRoot[],
	checkpoints?: ExcludeCheckpoints,
	inputPaths: readonly string[] = []
): void {
	const plan = planExclude(treeDir, roots, checkpoints?.afterOpen, inputPaths);
	checkpoints?.afterPlan?.();
	writeExcludePlan(plan, checkpoints);
}

/**
 * The managed block carries one line per owned directory, in the order the type
 * answered: git reads them as it reads any exclude file, and a family that owns
 * one directory gets exactly the single line it always got. The directories of
 * the inputs follow, one line each (##INPUTS-LOAD): delivered untracked like own
 * code, they are hidden from git the same way.
 */
function excludeBody(roots: readonly OwnedRoot[], inputPaths: readonly string[]): string {
	return [...roots.map((owned) => owned.path), ...inputPaths].map((path) => `/${path}/`).join('\n');
}

function planExclude(
	treeDir: string,
	roots: readonly OwnedRoot[],
	afterOpen?: () => void,
	inputPaths: readonly string[] = []
): ExcludePlan {
	const listings = listWorktrees(treeDir);
	if (listings === null) {
		// Keep the historical lower-level fallback for a path that is not a git
		// worktree at all (unit callers use it to exercise managed-block bytes).
		// A real repository whose worktree listing failed is different: choosing
		// the shared file there would be an unsafe fail-open.
		const repository = runGit({ args: ['rev-parse', '--is-inside-work-tree'], cwd: treeDir });
		if (repository.status === 0) {
			throw ckError(
				'ARTIFACT-BROKEN',
				'cannot inspect linked worktrees before choosing the own-code exclusion scope',
				'run git worktree list --porcelain in the fork repository, repair the reported error, and retry'
			);
		}
		const adminRoot = gitCommonDirOf(treeDir);
		const segments = ['info'];
		const parent = ensureAdminDirectory(adminRoot, segments, { what: 'info/exclude', create: false });
		const path = join(parent, 'exclude');
		const existing = readExcludeFile(adminRoot, path, afterOpen);
		return {
			kind: 'common-block',
			treeDir,
			adminRoot,
			adminSegments: segments,
			...planManagedBlock(path, existing, excludeBody(roots, inputPaths))
		};
	}
	const body = excludeBody(roots, inputPaths);
	if (listings.length > 1) {
		return planWorktreeExclude(treeDir, body);
	}
	const adminRoot = gitCommonDirOf(treeDir);
	const segments = ['info'];
	// Planning reads only: a missing directory is an absent exclude, a symlinked
	// one is a refusal, and nothing is created before the run is committed.
	const parent = ensureAdminDirectory(adminRoot, segments, { what: 'info/exclude', create: false });
	const path = join(parent, 'exclude');
	const existing = readExcludeFile(adminRoot, path, afterOpen);
	return { kind: 'common-block', treeDir, adminRoot, adminSegments: segments, ...planManagedBlock(path, existing, body) };
}

/**
 * The per-worktree plan: our own exclude file under the per-worktree admin
 * directory, the two config keys that make Git consult it, and the retirement
 * of our stale block from the shared info/exclude. Foreign config values and
 * foreign files are named and refused here, before any mutation of the run.
 */
function planWorktreeExclude(treeDir: string, body: string): ExcludePlanWorktree {
	const adminRoot = gitDirOf(treeDir);
	const segments = OWN_EXCLUDE_RELATIVE_PATH.split('/').slice(0, -1);
	const parent = ensureAdminDirectory(adminRoot, segments, { what: OWN_EXCLUDE_RELATIVE_PATH, create: false });
	const path = join(parent, OWN_EXCLUDE_RELATIVE_PATH.split('/').pop() ?? 'exclude');
	const existing = readExcludeFile(adminRoot, path);
	if (existing !== '' && markerLines(existing, EXCLUDE_BEGIN).length === 0 && markerLines(existing, EXCLUDE_END).length === 0) {
		throw malformedExclude(
			path,
			'this codkit-owned file carries foreign content',
			`remove the file (it is regenerated on every load) or move the patterns into the repository's own exclude configuration, then retry`
		);
	}
	const block = planManagedBlock(path, existing, body);

	const extension = worktreeConfigExtension(treeDir);
	if (extension.state === 'set' && extension.value !== 'true') {
		throw malformedExclude(
			path,
			`extensions.worktreeConfig is ${JSON.stringify(extension.value)}, not "true"`,
			'a foreign value of a shared git extension is never overwritten; resolve it manually, then retry'
		);
	}
	if (extension.state === 'set') {
		// Only readable once the extension is on; otherwise the key is unset.
		refuseForeignExcludesFile(treeDir, path);
	} else {
		// The extension is off, so a config.worktree that already exists is
		// inert - but enabling the extension would make it live, and a foreign
		// excludesFile in it must be refused HERE, at the preflight, not after
		// the run has moved refs. Read the file directly, the way git -f does.
		const worktreeConfig = join(gitDirOf(treeDir), 'config.worktree');
		refuseDormantForeignExcludesFile(treeDir, worktreeConfig, path);
	}
	// A repository-level (shared local) excludesFile is a deliberate foreign
	// decision too: the per-worktree key would shadow it for this worktree,
	// and shadowing somebody's configuration is not codkit's call. Personal
	// global/system values are deliberately NOT refused - the worktree key is
	// exactly the mechanism that scopes this worktree's exclusion away from
	// the machine's personal files.
	const shared = localConfigValue(treeDir, 'core.excludesFile');
	if (shared.state === 'set' && shared.value !== path) {
		throw malformedExclude(
			path,
			`the repository config already sets core.excludesFile=${shared.value}`,
			'a foreign repository-level exclude configuration is never shadowed; unset it (git config --unset core.excludesFile) or point it at the file above, then retry'
		);
	}

	// Retire our own stale managed block from the shared file, if an older
	// codkit left one there; foreign lines stay byte for byte.
	let legacyCommon: ManagedBlockPlan | null = null;
	const commonRoot = gitCommonDirOf(treeDir);
	const commonParent = ensureAdminDirectory(commonRoot, ['info'], { what: 'info/exclude', create: false });
	const commonPath = join(commonParent, 'exclude');
	const commonExisting = readExcludeFile(commonRoot, commonPath);
	const openers = markerLines(commonExisting, EXCLUDE_BEGIN);
	const closers = markerLines(commonExisting, EXCLUDE_END);
	if (openers.length > 0 || closers.length > 0) {
		if (openers.length !== 1 || closers.length !== 1) {
			throw malformedExclude(
				commonPath,
				`expected zero markers or one ordered pair, found ${openers.length} opening and ${closers.length} closing marker(s)`
			);
		}
		const opener = openers[0];
		const closer = closers[0];
		if (opener === undefined || closer === undefined || opener.end > closer.start) {
			throw malformedExclude(commonPath, 'the closing marker appears before the opening marker');
		}
		let without = `${commonExisting.slice(0, opener.start)}${commonExisting.slice(closer.end)}`;
		if (without !== '' && !endsWithEol(without)) {
			without = `${without}${preferredEol(commonExisting)}`;
		}
		legacyCommon = { path: commonPath, existing: commonExisting, next: without };
	}

	return { kind: 'worktree-local', treeDir, adminRoot, adminSegments: segments, ...block, legacyCommon };
}

/** The managed-block merge: zero markers appends, one ordered pair replaces. */
function planManagedBlock(path: string, existing: string, body: string): ManagedBlockPlan {
	const openers = markerLines(existing, EXCLUDE_BEGIN);
	const closers = markerLines(existing, EXCLUDE_END);
	const eol = preferredEol(existing);

	let next: string;
	if (openers.length === 0 && closers.length === 0) {
		const separation = existing === '' ? '' : endsWithEol(existing) ? eol : `${eol}${eol}`;
		next = `${existing}${separation}${EXCLUDE_BEGIN}${eol}${body}${eol}${EXCLUDE_END}${eol}`;
	} else if (openers.length === 1 && closers.length === 1) {
		const opener = openers[0];
		const closer = closers[0];
		if (opener === undefined || closer === undefined || opener.end > closer.start) {
			throw malformedExclude(path, 'the closing marker appears before the opening marker');
		}
		const blockEol = opener.eol === '' ? eol : opener.eol;
		next = `${existing.slice(0, opener.end)}${body}${blockEol}${existing.slice(closer.start)}`;
	} else {
		throw malformedExclude(
			path,
			`expected zero markers or one ordered pair, found ${openers.length} opening and ${closers.length} closing marker(s)`
		);
	}
	return { path, existing, next };
}

/** One exclude file, read the contained way: absent is empty, a symlink refuses. */
function readExcludeFile(root: string, path: string, afterOpen?: () => void): string {
	const repositoryPath = relative(root, path).split(sep).join('/');
	const read = readContainedFile(root, repositoryPath, { what: path, ...(afterOpen === undefined ? {} : { afterOpen }) });
	return read.state === 'ok' ? Buffer.from(read.bytes).toString('utf8') : '';
}

type GitConfigValue = { readonly state: 'unset' } | { readonly state: 'set'; readonly value: string };

function localConfigValue(treeDir: string, key: string): GitConfigValue {
	const result = runGit({ args: ['config', '--local', '--get', key], cwd: treeDir });
	if (result.status !== 0) {
		return { state: 'unset' };
	}
	const value = result.stdout.trim();
	return value === '' ? { state: 'unset' } : { state: 'set', value };
}

function worktreeConfigExtension(treeDir: string): GitConfigValue {
	return localConfigValue(treeDir, 'extensions.worktreeConfig');
}

/** The per-worktree core.excludesFile; only meaningful with the extension on. */
function worktreeExcludesFile(treeDir: string): GitConfigValue {
	const result = runGit({ args: ['config', '--worktree', '--get', 'core.excludesFile'], cwd: treeDir });
	if (result.status !== 0) {
		return { state: 'unset' };
	}
	const value = result.stdout.trim();
	return value === '' ? { state: 'unset' } : { state: 'set', value };
}

/**
 * Inspect an inert `config.worktree` before enabling the shared extension. The
 * file is read no-follow before and after git parses it; different bytes are a
 * race and refuse. This check is run both at planning and, under the common
 * lock, immediately before the extension mutation.
 */
function refuseDormantForeignExcludesFile(treeDir: string, worktreeConfig: string, ownedPath: string): void {
	const adminRoot = gitDirOf(treeDir);
	const before = readContainedFile(adminRoot, 'config.worktree', { what: worktreeConfig });
	if (before.state === 'absent') {
		return;
	}
	const latent = runGit({ args: ['config', '--includes', '-f', worktreeConfig, '--get', 'core.excludesFile'], cwd: treeDir });
	const after = readContainedFile(adminRoot, 'config.worktree', { what: worktreeConfig });
	if (after.state !== 'ok' || !Buffer.from(before.bytes).equals(Buffer.from(after.bytes))) {
		throw malformedExclude(worktreeConfig, 'changed while its dormant worktree configuration was being inspected', 'retry the command');
	}
	if (latent.status !== 0 && latent.status !== 1) {
		throw malformedExclude(
			worktreeConfig,
			`cannot parse dormant worktree configuration: ${latent.stderr.trim() || `git config exited ${latent.status}`}`,
			'repair config.worktree before enabling extensions.worktreeConfig'
		);
	}
	const value = latent.stdout.trim();
	if (latent.status === 0 && value !== '' && value !== ownedPath) {
		throw malformedExclude(
			ownedPath,
			`this worktree carries a dormant config.worktree with core.excludesFile=${value}`,
			'enabling extensions.worktreeConfig would make that foreign value live; resolve it manually (git config -f <git-dir>/config.worktree --unset core.excludesFile), then retry'
		);
	}
}

/**
 * Refuse a per-worktree excludesFile that is not ours, wherever it came from -
 * including a config.worktree that only became readable after codkit enabled
 * the extension. Never overwritten, never chained.
 */
function refuseForeignExcludesFile(treeDir: string, path: string): void {
	const excludesFile = worktreeExcludesFile(treeDir);
	if (excludesFile.state === 'set' && excludesFile.value !== path) {
		throw malformedExclude(
			path,
			`this worktree already has core.excludesFile=${excludesFile.value}`,
			'a foreign exclude configuration is never overwritten; unset it (git config --worktree --unset core.excludesFile) or point it at the file above, then retry'
		);
	}
}

function setWorktreeExcludesFile(treeDir: string, path: string): void {
	gitOk(
		{ args: ['config', '--worktree', 'core.excludesFile', path], cwd: treeDir },
		{
			code: 'CONFIG',
			message: `cannot set the per-worktree core.excludesFile to ${path}`,
			hint: 'check that the git configuration of the worktree is writable'
		}
	);
}

function enableWorktreeConfig(treeDir: string): void {
	gitOk(
		{ args: ['config', '--local', 'extensions.worktreeConfig', 'true'], cwd: treeDir },
		{
			code: 'CONFIG',
			message: 'cannot enable extensions.worktreeConfig (required for per-worktree exclude configuration)',
			hint: 'check that the repository configuration is writable'
		}
	);
}

function writeExcludePlan(plan: ExcludePlan, checkpoints?: ExcludeCheckpoints, workspaceId?: WorkspaceRecord['id']): void {
	if (plan.kind === 'common-block') {
		writeCommonExcludePlan(plan);
		return;
	}
	// The shared config file and the shared info/exclude are involved even
	// though the exclusion itself is per-worktree: serialize with everything
	// else that touches this repository's shared state.
	const handle =
		workspaceId === undefined
			? acquireCommonRepositoryLock(plan.treeDir, 'worktree-local exclude')
			: acquireWorkspaceRepositoryLock(plan.treeDir, `workspace ${workspaceId} worktree-local exclude`, workspaceId);
	try {
		writeWorktreeExcludePlan(plan, checkpoints);
	} finally {
		handle.release();
	}
}

function writeCommonExcludePlan(plan: ExcludePlanCommon): void {
	if (readExcludeFile(plan.adminRoot, plan.path) !== plan.existing) {
		throw malformedExclude(plan.path, 'the file changed after the preflight scan');
	}
	if (plan.next === plan.existing) {
		return;
	}
	writeContainedFileAtomic(plan.adminRoot, `${plan.adminSegments.join('/')}/${basename(plan.path)}`, {
		bytes: encodeUtf8(plan.next),
		what: plan.path
	});
}

function writeWorktreeExcludePlan(plan: ExcludePlanWorktree, checkpoints?: ExcludeCheckpoints): void {
	const commonRoot = gitCommonDirOf(plan.treeDir);
	const worktreeRoot = gitDirOf(plan.treeDir);
	const snapshots = [
		containedSnapshot(plan.adminRoot, plan.path),
		containedSnapshot(commonRoot, join(commonRoot, 'config')),
		containedSnapshot(worktreeRoot, join(worktreeRoot, 'config.worktree')),
		...(plan.legacyCommon === null ? [] : [containedSnapshot(commonRoot, plan.legacyCommon.path)])
	];
	try {
		if (readExcludeFile(plan.adminRoot, plan.path) !== plan.existing) {
			throw malformedExclude(plan.path, 'the file changed after the preflight scan');
		}
		const extension = worktreeConfigExtension(plan.treeDir);
		if (extension.state === 'set' && extension.value !== 'true') {
			throw malformedExclude(plan.path, `extensions.worktreeConfig is ${JSON.stringify(extension.value)}, not "true"`);
		}
		if (extension.state === 'unset') {
			refuseDormantForeignExcludesFile(plan.treeDir, join(worktreeRoot, 'config.worktree'), plan.path);
		} else {
			refuseForeignExcludesFile(plan.treeDir, plan.path);
		}

		// Materialize and verify the owned file before any config can point at it.
		if (plan.next !== plan.existing) {
			writeContainedFileAtomic(plan.adminRoot, OWN_EXCLUDE_RELATIVE_PATH, {
				bytes: encodeUtf8(plan.next),
				what: plan.path
			});
		}
		if (readExcludeFile(plan.adminRoot, plan.path) !== plan.next) {
			throw malformedExclude(plan.path, 'owned exclude verification failed after write');
		}
		checkpoints?.afterOwnedWrite?.();

		if (plan.legacyCommon !== null && plan.legacyCommon.next !== plan.legacyCommon.existing) {
			if (readExcludeFile(commonRoot, plan.legacyCommon.path) !== plan.legacyCommon.existing) {
				throw malformedExclude(plan.legacyCommon.path, 'the file changed after the preflight scan');
			}
			writeContainedFileAtomic(commonRoot, 'info/exclude', {
				bytes: encodeUtf8(plan.legacyCommon.next),
				what: plan.legacyCommon.path
			});
		}

		if (extension.state === 'unset') {
			enableWorktreeConfig(plan.treeDir);
			checkpoints?.afterExtensionEnable?.();
			refuseForeignExcludesFile(plan.treeDir, plan.path);
		}
		const excludesFileNow = worktreeExcludesFile(plan.treeDir);
		if (excludesFileNow.state === 'unset') {
			setWorktreeExcludesFile(plan.treeDir, plan.path);
		}
		checkpoints?.afterCoreSet?.();
	} catch (error) {
		try {
			for (const snapshot of [...snapshots].reverse()) restoreContainedSnapshot(snapshot);
		} catch (rollbackError) {
			throw ckError(
				'INTERNAL',
				`worktree-local exclude failed (${error instanceof Error ? error.message : String(error)}) and exact rollback also failed (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`,
				'inspect the repository config and per-worktree exclude before retrying'
			);
		}
		throw error;
	}
}

type ContainedSnapshot = { readonly root: string; readonly relative: string; readonly path: string; readonly bytes: Uint8Array | null };

function containedSnapshot(root: string, path: string): ContainedSnapshot {
	const repositoryPath = relative(root, path).split(sep).join('/');
	const read = readContainedFile(root, repositoryPath, { what: path });
	return { root, relative: repositoryPath, path, bytes: read.state === 'ok' ? read.bytes : null };
}

function restoreContainedSnapshot(snapshot: ContainedSnapshot): void {
	if (snapshot.bytes === null) {
		removeContainedFile(snapshot.root, snapshot.relative, { what: snapshot.path });
		return;
	}
	writeContainedFileAtomic(snapshot.root, snapshot.relative, { bytes: snapshot.bytes, what: snapshot.path });
}

type MarkerLine = { readonly start: number; readonly end: number; readonly eol: string };

function markerLines(text: string, marker: string): readonly MarkerLine[] {
	const found: MarkerLine[] = [];
	let start = 0;
	while (start < text.length) {
		let contentEnd = start;
		while (contentEnd < text.length && text[contentEnd] !== '\n' && text[contentEnd] !== '\r') {
			contentEnd += 1;
		}
		let end = contentEnd;
		let eol = '';
		if (text[contentEnd] === '\r' && text[contentEnd + 1] === '\n') {
			end = contentEnd + 2;
			eol = '\r\n';
		} else if (text[contentEnd] === '\r' || text[contentEnd] === '\n') {
			end = contentEnd + 1;
			eol = text[contentEnd] ?? '';
		}
		if (text.slice(start, contentEnd) === marker) {
			found.push({ start, end, eol });
		}
		if (end === start) {
			break;
		}
		start = end;
	}
	return found;
}

function preferredEol(text: string): string {
	const crlf = text.indexOf('\r\n');
	const lf = text.indexOf('\n');
	const cr = text.indexOf('\r');
	if (crlf !== -1 && (lf === -1 || crlf <= lf) && (cr === -1 || crlf <= cr)) {
		return '\r\n';
	}
	if (lf !== -1 && (cr === -1 || lf < cr)) {
		return '\n';
	}
	return cr === -1 ? '\n' : '\r';
}

function endsWithEol(text: string): boolean {
	return text.endsWith('\n') || text.endsWith('\r');
}

function malformedExclude(path: string, detail: string, hint?: string): CkError {
	return ckError(
		'CONFIG',
		`${path}: ${detail}`,
		hint ?? `restore exactly one ${EXCLUDE_BEGIN} / ${EXCLUDE_END} pair or remove both markers, then retry`,
		path
	);
}

/**
 * The hook body; regenerated by every load, so it cannot drift (PROP-012 sec. 5).
 * The marker line under the shebang claims the file the same way the patch-set
 * hooks do (PROP-007 sec. 19): a hook without it belongs to somebody else.
 *
 * The hook never rejects a commit (owner ruling RP-1: "instead of the refusal,
 * make it a reminder"). A commit in the tree is work that save extracts and the
 * destructive commands refuse over, so rejecting it guarded nothing; the hook
 * only says which command carries the work to the patchset, or that save will
 * refuse while HEAD is off the generated branch.
 */
export function treePreCommitHookScript(branch: string): string {
	return [
		'#!/bin/sh',
		HOOK_MARKER,
		'# Installed by codkit. Commits in this fork tree are work; codkit save extracts them.',
		`if [ "$${INTERNAL_COMMIT_ENV}" = "1" ]; then`,
		'\texit 0',
		'fi',
		'case "$(git symbolic-ref -q --short HEAD)" in',
		'\tcodkit/applied/*)',
		'\t\techo "codkit: this commit is work in the fork tree; it reaches patchset only when you run codkit save or codkit sync" >&2',
		'\t\t;;',
		'\t*)',
		`\t\techo "codkit: HEAD is not on ${branch}; codkit save will refuse until you switch back (git switch ${branch})" >&2`,
		'\t\t;;',
		'esac',
		'exit 0',
		''
	].join('\n');
}

/** What codkit wrote before the ownership marker existed: still ours to renew. */
const LEGACY_TREE_PRE_COMMIT_HOOK = [
	'#!/bin/sh',
	'# Installed by codkit. Commits in this fork tree are made by codkit only.',
	`if [ "$${INTERNAL_COMMIT_ENV}" != "1" ]; then`,
	'\techo "codkit: manual commits in the fork tree are forbidden;" >&2',
	'\techo "codkit: save your work with: codkit save (from the patchset repo)." >&2',
	'\techo "codkit: This tree is managed by codkit." >&2',
	'\texit 1',
	'fi',
	'exit 0',
	''
].join('\n');

/**
 * The effective hooks path for one config scope, or null when that scope's
 * resolution fails (`core.hooksPath=/dev/null` makes `--git-path hooks/*`
 * fatal, for instance). A failure is never proof of anything: the caller
 * reports the guard as unprovable, not as active.
 */
function effectiveHooksPath(treeDir: string, machineConfig: boolean): string | null {
	if (!machineConfig) {
		const resolved = effectiveGitPath(treeDir, 'hooks/pre-commit');
		return resolved.ok ? resolved.path : null;
	}
	const result = runGitUserPathResolution({ cwd: treeDir, relative: 'hooks/pre-commit' });
	if (result.status !== 0) {
		return null;
	}
	const line = result.stdout.trim();
	return line === '' ? null : line;
}

export function writeTreeHook(treeDir: string, branch: string, out: Output, afterOpen?: () => void): boolean {
	// A linked worktree shares the hooks directory with every sibling worktree
	// of its repository, so a codkit hook here would also speak in trees codkit
	// does not manage: its reminder names this tree's generated branch. Nothing
	// is written there, nor at the old unused per-worktree appended location;
	// the reminder is simply off, and the load/save refusal remains the guard.
	if (isLinkedGitLayout(gitDirOf(treeDir), gitCommonDirOf(treeDir))) {
		out.warn(
			`linked worktree ${treeDir}: not installing the pre-commit hook; hooks are shared by every worktree of a repository, ` +
				'so a codkit reminder here would speak for sibling worktrees codkit does not manage too (the commit reminder is unavailable in this tree; ' +
				'load and save still refuse over unextracted commits)',
			'MARK-RO'
		);
		return false;
	}
	// The repository's own administrative hooks directory, and nothing else:
	// `--git-path hooks/<name>` follows core.hooksPath, which may name a
	// directory outside the repository (a user's or a site-wide hooks
	// collection). Codkit has no authority over such a location, so the reminder
	// is written under the tree's own git dir, never at the configured path.
	const gitDir = gitDirOf(treeDir);
	const hooksDirPath = join(gitDir, 'hooks');
	const path = join(hooksDirPath, 'pre-commit');
	try {
		// Contained administrative write: a symlinked hooks directory or a
		// symlinked hook file refuses instead of landing outside git admin.
		const hookPath = join(gitDir, 'hooks', 'pre-commit');
		const existing = readContainedFile(gitDir, 'hooks/pre-commit', {
			what: hookPath,
			...(afterOpen === undefined ? {} : { afterOpen })
		});
		if (existing.state === 'ok') {
			const current = Buffer.from(existing.bytes).toString('utf8');
			if (!isOurs(current) && current !== LEGACY_TREE_PRE_COMMIT_HOOK) {
				out.warn(
					`${hookPath} is a foreign pre-commit hook; codkit never overwrites or chains somebody else's hook. ` +
						'The commit reminder is not installed in this tree; remove the foreign hook if you want codkit to govern it',
					'MARK-RO'
				);
				return false;
			}
		}
		writeContainedFileAtomic(gitDir, 'hooks/pre-commit', {
			bytes: encodeUtf8(treePreCommitHookScript(branch)),
			mode: 0o755,
			what: hookPath
		});
	} catch (error) {
		out.warn(
			`cannot install the fork-tree pre-commit hook ${path}: ${error instanceof Error ? error.message : String(error)}; ` +
				'its commit reminder will not print, and commits stay work that codkit save extracts',
			'MARK-RO'
		);
		return false;
	}
	// Honesty about the effect, not just the write, and across every config
	// scope: the isolated resolution sees the repository's own config, the
	// machine resolution sees the global and system config the user's git
	// actually runs with. The reminder is only "on" when both name our copy;
	// anything else - a custom core.hooksPath anywhere, or a resolution that
	// fails outright (core.hooksPath=/dev/null) - means git will not run this
	// copy, and saying otherwise would advertise a reminder that is not there. The
	// copy is still kept: it is the repository's own location, regenerated by
	// every load, and it becomes the live reminder the moment the config is gone.
	const isolated = effectiveHooksPath(treeDir, false);
	const machine = effectiveHooksPath(treeDir, true);
	if (isolated === null || machine === null) {
		out.warn(
			`${treeDir}: cannot prove which pre-commit hook git runs (effective path resolution failed; a configured ` +
				`core.hooksPath such as /dev/null breaks it); the codkit hook at ${path} may not run, so its commit reminder is ` +
				'not proven to print. Fix or remove core.hooksPath (git config --unset core.hooksPath) to make the reminder provable',
			'MARK-RO'
		);
		return false;
	}
	if (!sameEffectivePath(isolated, path) || !sameEffectivePath(machine, path)) {
		const effective = !sameEffectivePath(machine, path) ? machine : isolated;
		out.warn(
			`${treeDir}: git runs pre-commit hooks from ${effective} because of a configured core.hooksPath (repository, global ` +
				`or system scope); the codkit hook at ${path} will not run, so its commit reminder will not print while that ` +
				'config remains (git keeps executing the configured hook)',
			'MARK-RO'
		);
		return false;
	}
	return true;
}

/** Platform-aware normal-vs-linked Git layout predicate. */
export function isLinkedGitLayout(gitDir: string, commonDir: string, platform: NodeJS.Platform = process.platform): boolean {
	return !sameEffectivePath(gitDir, commonDir, platform);
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function dryRunPlan(
	options: SyncEngineOptions,
	plan: readonly Artifact[],
	context: OverlayVarContext,
	branch: string,
	upstreamBase?: UpstreamBaseState
): SyncResult {
	const { out } = options;
	const broken: string[] = [];
	const localPinSha = localPinShaOf(options.resolution.path, options.config);
	const effectiveRootPin = upstreamBase?.active && upstreamBase.fresh && upstreamBase.rootTip !== null ? upstreamBase.rootTip : localPinSha;
	const effectiveChildPins = upstreamBase?.active ? effectiveChildPinMap(upstreamBase) : undefined;
	const extraBaseRepos = upstreamBase?.active ? [...upstreamBase.touchedChildRepos, ...upstreamBase.externalRepos] : [];
	const childRepos = collectPlanChildRepos(options.resolution.path, options.type, plan, extraBaseRepos);
	const allRepos = normalizePatchedRepos(childRepos);
	const pinEntries = plan.some((artifact) => artifact.kind === 'removed')
		? readTreeEntries(options.resolution.path, effectiveRootPin)
		: null;
	const pinFiles = pinEntries === null ? [] : [...pinEntries].filter(([, entry]) => entry.mode !== '040000').map(([path]) => path);
	for (const artifact of plan) {
		try {
			const routed = childRepos.length === 0 ? null : routeTargetPath(options.resolution.path, artifact.target, allRepos);
			if (routed !== null && routed.isChild) {
				dryRunChildArtifact({
					artifact,
					treeDir: options.resolution.path,
					patchesDir: options.patchesDir,
					config: options.config,
					localPinSha,
					repo: routed.repo,
					context,
					...(effectiveChildPins === undefined ? {} : { effectiveChildBaseShas: effectiveChildPins }),
					...(upstreamBase?.active && !upstreamBase.fresh
						? {
								readBaseBytes: (innerPath: string) =>
									readUpstreamBaseBlob({
										treeDir: options.resolution.path,
										rawPinSha: localPinSha,
										type: options.type,
										repo: routed.repo,
										innerPath,
										state: upstreamBase
									})
							}
						: {})
				});
			} else if (artifact.kind === 'patch') {
				const baseBytes =
					upstreamBase?.active && !upstreamBase.fresh
						? (readUpstreamBaseBlob({
								treeDir: options.resolution.path,
								rawPinSha: localPinSha,
								type: options.type,
								repo: ROOT_REPO,
								innerPath: toPosix(artifact.target),
								state: upstreamBase
							}) ?? undefined)
						: undefined;
				applyPatchAtPin(artifact, options, effectiveRootPin, baseBytes);
			} else if (artifact.kind === 'overlay') {
				renderOverlayTarget(artifact.overlays, options.resolution.path, effectiveRootPin, context);
			} else if (artifact.kind === 'removed') {
				if (expandRemovedTargets([artifact.entry], pinFiles).length === 0) {
					throw ckError(
						'ARTIFACT-BROKEN',
						`${artifact.id}: materialized removal target ${artifact.target} matched no file at pin ${pinKey(options.config.pin)}`,
						'remove the stale entry from delta/removed.json or update its target path',
						artifact.artifactPath
					);
				}
			} else {
				assertTargetAtPin(options.resolution.path, effectiveRootPin, artifact.entry);
			}
		} catch (error) {
			if (!isCkError(error)) {
				throw error;
			}
			broken.push(artifact.artifactPath);
			out.addError(error.toPayload());
		}
	}
	if (broken.length > 0) {
		out.info(`dry run: ${broken.length} of ${plan.length} artifact(s) do not apply at the pin`);
		return result('broken', 1, { branch, artifacts: plan.length, broken });
	}
	out.info(`dry run: ${plan.length} artifact(s), all applicable`);
	return result('dry-run', 0, { branch, artifacts: plan.length });
}

function reportBroken(out: Output, error: unknown, branch: string): SyncResult {
	if (!isCkError(error) || error.code !== 'ARTIFACT-BROKEN') {
		throw error;
	}
	out.addError(error.toPayload());
	return result('broken', 1, { branch, broken: [error.file ?? 'unknown artifact'] });
}

/** What the guard decides about a dirty tree. */
type OwnSideVerdict =
	/** Unextracted work in the tree: CK-E-DIRTY-TREE. */
	| { readonly kind: 'unextracted' }
	/** Both sides edited the same own file: CK-E-BOTH-SIDES-EDITED. */
	| { readonly kind: 'both-sides'; readonly error: CkError }
	/** Only patchset moved: announce it and apply the patchset version. */
	| { readonly kind: 'patchset-side'; readonly text: string };

/**
 * ##PATCHSET-SIDE-EDIT-RULE: own code edited in patchset while the tree is otherwise
 * clean is not "unextracted work" - at load time patchset is the direction of
 * truth, so the difference is announced and then applied.
 *
 * The sides are told apart file by file, against the own map of the mark
 * (PROP-006 ##TREE-MARK): a file that still equals the mark did not move on that
 * side. When both sides moved away from the mark and from each other, no
 * direction of truth exists and the run stops with CK-E-BOTH-SIDES-EDITED.
 *
 * Without a map - a mark from before it existed, or no mark at all - the classes
 * come out `unknown` and the guard stays strict, exactly as it did before the
 * map: the fingerprint is then the only evidence that patchset is the side that
 * moved.
 */
function judgeOwnSides(
	drift: {
		readonly upstream: readonly string[];
		readonly own: readonly OwnDivergence[];
		readonly extensions: readonly OwnExtensionDivergence[];
	},
	patchesDir: string,
	treeDir: string,
	roots: readonly OwnedRoot[],
	mark: TreeMark | null,
	fingerprint: string,
	materializer: Materializer | null,
	artifacts: Readonly<Record<string, string>> | null
): OwnSideVerdict {
	if (drift.upstream.length > 0) {
		return { kind: 'unextracted' };
	}
	const extensions = loadOwnManifest(patchesDir).extensions;
	const prefixes = materializer === null ? [] : ownExtensionTreePrefixes(materializer, extensions);
	const status = runGit({ cwd: treeDir, args: ['status', '--porcelain=v1', '-z', '--untracked-files=no'] });
	if (
		status.status !== 0 ||
		porcelainZEntries(status.stdout).some((entry) => entry.status[0] !== ' ' && prefixes.some((prefix) => entry.path.startsWith(prefix)))
	) {
		return { kind: 'unextracted' };
	}
	const extensionClasses = materializer === null ? [] : classifyOwnExtensions(materializer, patchesDir, treeDir, extensions, artifacts);
	if (extensionClasses.some((entry) => entry.kind === 'unknown' && entry.tree !== null)) {
		return { kind: 'unextracted' };
	}
	const classes = [...classifyAllOwn(patchesDir, treeDir, roots, (owned) => ownMarkFilesOf(mark, owned)), ...extensionClasses].filter(
		(entry) => entry.kind !== 'same'
	);
	const bothSides = classes.find((entry) => entry.kind === 'both-edited');
	if (bothSides !== undefined) {
		return { kind: 'both-sides', error: bothSidesError(bothSides) };
	}
	if (classes.some((entry) => entry.kind === 'tree-edited')) {
		return { kind: 'unextracted' };
	}
	const changed = classes.filter((entry) => entry.kind === 'patchset-edited');
	if (changed.length > 0) {
		return { kind: 'patchset-side', text: patchsetSideText(changed) };
	}
	// No map: fall back to the evidence the fingerprint gives (a tree file that
	// exists only in the tree is unextracted work whatever the fingerprint says).
	if (mark === null || mark.deltaFingerprint === fingerprint) {
		return { kind: 'unextracted' };
	}
	if (drift.own.some((divergence) => divergence.kind === 'tree-only')) {
		return { kind: 'unextracted' };
	}
	const unknown = drift.own.filter((divergence) => divergence.kind === 'both');
	if (unknown.length === 0) {
		return { kind: 'unextracted' };
	}
	return { kind: 'patchset-side', text: patchsetSideText(unknown) };
}

/**
 * The dirt the guard sees is the commits and nothing else (D11's boundary): no
 * upstream path, no own divergence that carries work. Only then may `--discard`
 * answer the refusal, because everything it did not ask about is clean.
 */
function commitsOnlyDirt(drift: DriftResult): boolean {
	return (
		drift.upstream.length === 0 &&
		drift.own.every((divergence) => divergence.kind === 'patchset-only') &&
		drift.extensions.every((divergence) => divergence.kind === 'patchset-only')
	);
}

/**
 * The discard's precondition (the D6 discipline, phrased for D11): the rebuild
 * is about to make the commits unreachable, so the set judged droppable must
 * still be exactly the set present. A commit that appeared in between is work
 * nobody asked to drop, and burying it is the failure mode the flag exists to
 * make impossible.
 */
function assertDiscardSetHeld(selected: { readonly commits: readonly TreeCommit[] }, current: TreeCommits): void {
	const held = new Set(current.commits.map((commit) => commit.sha));
	const same = selected.commits.length === current.commits.length && selected.commits.every((commit) => held.has(commit.sha));
	if (same) {
		return;
	}
	throw ckError(
		'INTERNAL',
		`the fork tree changed during load --discard: ${current.commits.length} commit(s) not in patchset now, ${selected.commits.length} when the run started`,
		'nothing was rebuilt and nothing was discarded; re-run codkit load --discard over the new state'
	);
}

/** One own file, as every classification of own code carries it. */
type OwnedFilePlace = { readonly owned: OwnedRoot; readonly relative: string };

/**
 * The paths of a diagnostic about own code are paths in the delta, and the delta
 * addresses an owned directory by its role (##OWN-ROOTS-IN-THE-DELTA): the own
 * root is `delta/own/`, every other owned directory is `delta/own-roots/<role>/`.
 * A message that spelled the first one for all of them sent the reader to a
 * directory that does not hold the file.
 */
function deltaPathOf(entry: OwnedFilePlace): string {
	return `${entry.owned.deltaDir}/${entry.relative}`;
}

function patchsetSideText(changed: readonly OwnedFilePlace[]): string {
	const names = changed.map(deltaPathOf).join(', ');
	return `own code was edited in patchset since this tree was last synced (${names}); the patchset version is being applied over the tree`;
}

/** The one diagnostic both `load` and `save` raise for a two-sided own edit. */
export function bothSidesError(entry: OwnedFilePlace): CkError {
	return ckError(
		'BOTH-SIDES-EDITED',
		'own code was edited in patchset and in the fork tree, in different ways',
		'resolve manually: keep one side, then codkit load/save',
		deltaPathOf(entry)
	);
}

/**
 * The branch-relative paths this build supplies from the own layer, extensions
 * included. `ci` uses them to recognise its own generated own-code findings
 * (##OWN-EXTENSION-UNIT: an own extension is committed on the generated branch
 * exactly like own code).
 */
function generatedOwnPathsOf(evidence: GeneratedOwnEvidence): readonly string[] {
	return [...evidence.ownTargets, ...evidence.extensionTargets];
}

function reportOwn(out: Output, own: OwnSyncReport): void {
	out.info(`own code: ${own.total} file(s), ${own.copied} copied, ${own.removed} removed`);
}

/**
 * ##OWN-EXTENSION-UNIT: said only when the layer is in use. A patchset without
 * own extensions would otherwise get a line about nothing on every load.
 */
function reportOwnExtensions(out: Output, report: OwnExtensionSyncReport): void {
	if (report.total === 0 && report.removed === 0) {
		return;
	}
	out.info(`own extensions: ${report.total} file(s), ${report.copied} copied, ${report.removed} removed`);
}

/**
 * The extensions the manifest declares. Read at the point of use rather than
 * carried through the option types: the manifest is already parsed by the
 * ownership preflight of this run, so a broken one has stopped it long before.
 */
function declaredOwnExtensions(patchesDir: string): readonly OwnExtension[] {
	return loadOwnManifest(patchesDir).extensions;
}

/**
 * The `isStrandedExtension` predicate of the guard, in the shape the guard asks
 * in (##DRIFT-GUARD-PREDICATE, the stranded exception).
 *
 * A manifest that does not parse declares nothing here rather than throwing:
 * the guard runs before the plan is built and has to reach a verdict even over
 * a repository somebody left half-edited, exactly as the rest of the predicate
 * does; the parse failure is named a few steps later by the code whose subject
 * it is.
 */
function strandedExtensionHook(
	materializer: Materializer,
	patchesDir: string,
	treeDir: string,
	pinSha: string
): (entry: PorcelainEntry) => boolean {
	let declared: readonly OwnExtension[] = [];
	try {
		declared = declaredOwnExtensions(patchesDir);
	} catch {
		declared = [];
	}
	const classify = strandedExtensionClassifier(materializer, treeDir, pinSha, declared);
	return (entry) => classify(entry.path);
}

/**
 * The variable context of the config-overlay layer (PROP-005 ##OVERLAY-VARS).
 * Exported because `overlay apply|check` materializes the same values outside a
 * load, and two definitions of `build.date` would be one too many.
 */
export function overlayVarContext(config: CodkitConfig, pinDateIso: string, patchSetCommit: string): OverlayVarContext {
	return {
		pinTag: config.pin.tag ?? '',
		pinSha: config.pin.sha,
		pinDate: config.pin.date,
		patchSetCommit,
		// Deterministic by construction: the wall clock would make the dev
		// channel differ between two runs of the same load.
		buildDate: pinDateIso
	};
}

type ResultParts = {
	readonly branch: string;
	readonly branchTip?: string | null;
	readonly artifacts?: number;
	readonly own?: OwnSyncReport;
	readonly cleaned?: number;
	readonly changedPaths?: readonly string[];
	readonly nonPatchTargets?: readonly string[];
	readonly generatedOwnPaths?: readonly string[];
	readonly dirtyFiles?: readonly string[];
	readonly broken?: readonly string[];
	readonly discarded?: readonly string[];
	readonly discardedRef?: string | null;
	readonly discardedPaths?: readonly string[];
	readonly fastPathReason?: string;
	readonly restoredBytes?: readonly string[];
	readonly inputs?: readonly InputDelivery[];
	readonly bundles?: readonly BundleReport[];
	readonly subrepoTips?: Readonly<Record<string, string>>;
};

function result(status: SyncStatus, exitCode: number, parts: ResultParts): SyncResult {
	const changedPaths = parts.changedPaths ?? [];
	return {
		exitCode,
		status,
		branch: parts.branch,
		branchTip: parts.branchTip ?? null,
		artifacts: parts.artifacts ?? 0,
		own: parts.own ?? NO_OWN,
		cleaned: parts.cleaned ?? 0,
		changedFiles: changedPaths.length,
		changedPaths,
		nonPatchTargets: parts.nonPatchTargets ?? [],
		generatedOwnPaths: parts.generatedOwnPaths ?? [],
		dirtyFiles: parts.dirtyFiles ?? [],
		broken: parts.broken ?? [],
		discarded: parts.discarded ?? [],
		discardedRef: parts.discardedRef ?? null,
		discardedPaths: parts.discardedPaths ?? [],
		fastPathReason: parts.fastPathReason ?? null,
		restoredBytes: parts.restoredBytes ?? [],
		inputs: parts.inputs ?? [],
		bundles: parts.bundles ?? [],
		...(parts.subrepoTips === undefined ? {} : { subrepoTips: parts.subrepoTips })
	};
}

/** git takes forward slashes on every platform; paths in argv are converted. */
export function toPosix(path: string): string {
	return path.split('\\').join('/');
}

/** The generated branch of a pin; the command names it in its output. */
export function generatedBranchName(config: CodkitConfig): string {
	return `${config.generatedBranchPrefix}${pinKey(config.pin)}`;
}
