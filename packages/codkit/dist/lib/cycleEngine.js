/** @scope spec://codkit/modules/codkit/PROP-009#phases */
import { pinKey } from './pinIdentity.js';
import { createHash } from 'node:crypto';
import { applyCycleClassification, previewCycleApply } from './cycleClassify.js';
import { commitCycleAtom } from './cycleCommit.js';
import { CYCLE_APPLY_RECORD_PATH, clearCycleApplyRecord, makeCycleApplyRecord, readCycleApplyRecord, updateCycleApplyRecord, writeCycleApplyRecord } from './cycleEngineRecord.js';
import { clearCycleTerminalRecord } from './cycleEngineTerminal.js';
import { byteSorted, fileDigest, readText, renameReferencePaths, toJson } from './cycleEngineIo.js';
import { pendingTerminal, pendingTransition, planStabilizationTransition, planTerminalTransaction, resumeCycleTerminal, resumeCycleTransition } from './cycleEngineTransactions.js';
import { readCycleJournal } from './cycleJournal.js';
import { appendCycleJournalEntry } from './cycleJournal.js';
import { materializeCycleApply } from './cycleMaterialize.js';
import { planCycleRegeneration, regenerateCycle } from './cycleRegenerate.js';
import { runCycleResolve } from './cycleResolve.js';
import { CYCLE_STATE_PATH, cycleStateSchema, readCycleState, writeCycleState } from './cycleState.js';
import { treeId } from './fingerprint.js';
import { runGit } from './gitx.js';
import { buildInventory } from './inventory.js';
import { acquireLock } from './lock.js';
import { ckError } from './messages.js';
import { ownedRootsOf } from './ownedRoots.js';
import { RESOURCE_MAP_PATH } from './layers/resource.js';
import { OWN_MANIFEST_PATH } from './layers/ownManifest.js';
import { loadOverlays } from './layers/overlay.js';
import { isNpmLockTarget, isPackageManifestTarget, isPnpmLockTarget, isPnpmWorkspaceTarget, resolvePnpmLockForManifest } from './layers/pnpmPairs.js';
import { porcelainZEntries } from './driftGuard.js';
const GLOBAL_LOCK_ID = 'cycle-global';
const JOURNAL_ACTOR = 'agent:codkit';
const RESOLVE_OUTCOMES = ['conflict', 'target-deleted', 'rule-broken', 'contract-failed'];
/** Advance at most one externally meaningful atom while owning both locks. */
export async function continueCycle(options) {
    const commits = [];
    const cycleLock = acquireLock(options.patchesDir, GLOBAL_LOCK_ID, 'cycle continue');
    try {
        const treeLock = acquireLock(options.patchesDir, treeId(options.resolution.path), 'cycle continue', undefined, cycleLock);
        try {
            return await continueLocked(options, { cycle: cycleLock, tree: treeLock }, commits);
        }
        finally {
            treeLock.release();
        }
    }
    finally {
        cycleLock.release();
    }
}
async function continueLocked(options, locks, commits) {
    const transition = pendingTransition(options.patchesDir);
    if (transition !== null)
        return resumeCycleTransition(options, transition, commits);
    const observedState = readCycleState(options.patchesDir);
    let terminal = pendingTerminal(options.patchesDir);
    if (terminal?.checkpoint === 'committed' &&
        observedState !== null &&
        terminal.state.targetPin.sha !== observedState.targetPin.sha &&
        options.config.pin.sha === observedState.targetPin.sha &&
        runGit({ args: ['merge-base', '--is-ancestor', terminal.commitSha ?? '', 'HEAD'], cwd: options.patchesDir }).status === 0) {
        clearCycleTerminalRecord(options.patchesDir);
        const staleApply = readCycleApplyRecord(options.patchesDir);
        if (staleApply !== null && staleApply.targetPin.sha !== observedState.targetPin.sha)
            clearCycleApplyRecord(options.patchesDir);
        terminal = null;
    }
    if (terminal !== null)
        return resumeCycleTerminal(options, terminal, commits);
    let state = observedState;
    if (state === null) {
        throw ckError('CONFIG', 'cycle state is absent without a committed terminal receipt', 'run cycle status or start a new cycle');
    }
    const record = readCycleApplyRecord(options.patchesDir);
    state = reconcileClassifiedState(options.patchesDir, state, record);
    assertRecordIdentity(options.patchesDir, state, record);
    if (record?.checkpoint === 'regenerated' && record.regenerationCommit === null) {
        return finishRegenerationCommit(options, state, record, commits);
    }
    if (state.phase === 'apply')
        return applyPhase(options, state, record, locks, commits);
    if (state.phase === 'renames')
        return renamesPhase(options, state, requireRecord(record), commits);
    if (state.phase === 'regen')
        return regenerationPhase(options, state, requireRecord(record), commits);
    if (state.phase === 'resolve')
        return resolvePhase(options, state, requireRecord(record), locks, commits);
    if (state.phase === 'deps-advisory' || state.phase === 'stabilize') {
        return planStabilizationTransition(options, state, locks, commits);
    }
    if (state.phase === 'done')
        return planTerminalTransaction(options, state, commits);
    throw ckError('CONFIG', `cycle continue cannot advance phase ${state.phase}`, 'finish cycle start or restart its transaction');
}
function applyPhase(options, state, record, locks, commits) {
    const preview = previewCycleApply(baseClassifyOptions(options, state));
    // A resource whose target moved upstream stays clean - the copy replaces the
    // file whole - and is named here, with the size of the change and the
    // command that shows it (PROP-005 ##RESOURCE-UPSTREAM-CHANGE).
    for (const change of preview.upstreamResourceChanges) {
        const size = change.insertions === null ? 'binary' : `+${change.insertions}/-${change.deletions} lines`;
        options.out.warn(`resource ${change.artifactId}: upstream changed ${change.targetPath} between ${pinKey(state.sourcePin)} and ${pinKey(state.targetPin)} (${size}); ` +
            `the carried copy replaces it unchanged, so review the upstream change: git -C ${options.resolution.path} diff ${state.sourcePin.sha} ${state.targetPin.sha} -- ${change.targetPath}`);
    }
    const nextRecord = recordFromClassification(options, state, preview, record);
    const reviewToken = previewToken(preview);
    const resourceReview = preview.classifications.some((item) => item.kind === 'resource' && item.outcome !== 'clean');
    const reviewStop = resourceReview ? 'resource-rename-review' : preview.renameBatch.needsReview ? 'rename-review' : null;
    const expectedAction = reviewStop === 'resource-rename-review' ? 'review and update resource rename mappings' : 'review detected patch renames';
    const exactStoppedState = reviewStop !== null && matchesReviewState(state, preview, expectedAction);
    const implicitReview = reviewStop === 'rename-review' &&
        record?.checkpoint === 'preview' &&
        record.reviewToken === reviewToken &&
        record.reviewStop === reviewStop &&
        exactStoppedState;
    const reviewedRenames = options.reviewedRenames === true || implicitReview;
    const patchReview = preview.renameBatch.needsReview && !reviewedRenames;
    if (resourceReview || patchReview) {
        const stop = resourceReview ? 'resource-rename-review' : 'rename-review';
        const action = resourceReview ? 'review and update resource rename mappings' : 'review detected patch renames';
        const stopped = exactStoppedState
            ? state
            : cycleStateSchema.parse({
                ...transition(state, 'apply', action, now(options, state.updatedAt)),
                artifacts: preview.buckets,
                renames: preview.renames
            });
        writeCycleState(options.patchesDir, stopped);
        checkpoint(options, 'apply-review-state-written');
        writeCycleApplyRecord(options.patchesDir, updateCycleApplyRecord(nextRecord, { reviewToken, reviewStop: stop }));
        checkpoint(options, 'apply-preview-persisted');
        return result(3, 'stopped', stopped, stop, commits, {
            phase: 'apply',
            reviewRequired: true,
            renames: preview.renames
        });
    }
    writeCycleApplyRecord(options.patchesDir, nextRecord);
    const classified = applyCycleClassification({
        ...baseClassifyOptions(options, state),
        locks,
        ...(preview.renameBatch.needsReview ? { reviewedRenames: true } : {})
    });
    checkpoint(options, 'apply-classification-applied');
    const classifiedRecord = recordFromClassification(options, state, classified, nextRecord);
    const durableClassified = updateCycleApplyRecord(classifiedRecord, { checkpoint: 'classified', renameParent: head(options.patchesDir) });
    const classifiedState = classifiedStateFrom(state, durableClassified);
    writeCycleApplyRecord(options.patchesDir, durableClassified);
    checkpoint(options, 'apply-classified-record-written');
    writeCycleState(options.patchesDir, classifiedState);
    checkpoint(options, 'apply-classified');
    return renamesPhase(options, classifiedState, requireRecord(readCycleApplyRecord(options.patchesDir)), commits);
}
function renamesPhase(options, state, record, commits) {
    let current = record;
    if (current.renamePaths.length > 0 && current.renameCommit === null) {
        const committed = commitCycleAtom({
            workspace: options.config.workspace?.record,
            patchesDir: options.patchesDir,
            expectedBranch: state.branch,
            expectedParent: current.renameParent,
            targetTag: pinKey(state.targetPin),
            subject: `refactor(cycle): follow upstream renames for ${pinKey(state.targetPin)}`,
            paths: [...current.renamePaths, CYCLE_STATE_PATH],
            timestamp: current.createdAt
        });
        if (committed.sha !== null)
            commits.push(committed.sha);
        current = updateCycleApplyRecord(current, { renameCommit: committed.sha });
        writeCycleApplyRecord(options.patchesDir, current);
        checkpoint(options, 'renames-committed');
    }
    if (current.checkpoint === 'classified') {
        materializeCycleApply({
            patchesDir: options.patchesDir,
            resolution: options.resolution,
            config: options.config,
            type: options.type,
            sourcePin: state.sourcePin,
            classifications: artifactClassifications(current.classifications),
            renames: current.renames,
            ownRenameAuthority: {
                parent: current.renameParent,
                commit: current.renameCommit,
                paths: current.renamePaths
            },
            out: options.out
        });
        current = updateCycleApplyRecord(current, {
            checkpoint: 'materialized',
            regenerationParent: head(options.patchesDir)
        });
        writeCycleApplyRecord(options.patchesDir, current);
        checkpoint(options, 'apply-materialized');
    }
    const next = transition(state, 'regen', 'regenerate classified artifacts against the target pin', now(options, state.updatedAt));
    writeCycleState(options.patchesDir, next);
    return regenerationPhase(options, next, current, commits);
}
function regenerationPhase(options, state, record, commits) {
    if (record.checkpoint !== 'materialized' && record.checkpoint !== 'regenerated') {
        throw ckError('ARTIFACT-BROKEN', `cycle apply record cannot regenerate from ${record.checkpoint}`);
    }
    let current = record;
    if (current.checkpoint === 'materialized') {
        const regenerationOptions = {
            patchesDir: options.patchesDir,
            type: options.type,
            state,
            classifications: current.classifications,
            causes: current.causes
        };
        if (current.regenerationPaths.length === 0) {
            const plan = planCycleRegeneration(regenerationOptions);
            current = updateCycleApplyRecord(current, {
                regenerationPaths: byteSorted(plan.operations.map((operation) => operation.path))
            });
            writeCycleApplyRecord(options.patchesDir, current);
            checkpoint(options, 'regeneration-planned');
        }
        regenerateCycle(regenerationOptions);
        current = updateCycleApplyRecord(current, {
            checkpoint: 'regenerated'
        });
        writeCycleApplyRecord(options.patchesDir, current);
        checkpoint(options, 'apply-regenerated');
    }
    const blockers = ['conflict', 'target-deleted', 'rule-broken', 'contract-failed'].flatMap((outcome) => state.artifacts[outcome]);
    appendAutomaticJournal(options.patchesDir, state, current);
    const next = transition(state, blockers.length === 0 ? 'deps-advisory' : 'resolve', blockers.length === 0 ? 'inspect dependency advisory' : `resolve ${blockers.length} classified blocker(s)`, now(options, state.updatedAt));
    writeCycleState(options.patchesDir, next);
    return finishRegenerationCommit(options, next, current, commits);
}
function finishRegenerationCommit(options, state, record, commits) {
    const parent = record.regenerationParent;
    if (parent === null)
        throw ckError('ARTIFACT-BROKEN', 'regeneration record has no exact parent');
    const journal = journalRelativePath(pinKey(state.targetPin));
    const paths = byteSorted([
        ...regenerationPaths(record),
        CYCLE_STATE_PATH,
        ...(readText(options.patchesDir, journal) === null ? [] : [journal])
    ]);
    const committed = commitCycleAtom({
        workspace: options.config.workspace?.record,
        patchesDir: options.patchesDir,
        expectedBranch: state.branch,
        expectedParent: parent,
        targetTag: pinKey(state.targetPin),
        subject: `chore(cycle): regenerate delta for ${pinKey(state.targetPin)}`,
        paths,
        timestamp: record.createdAt,
        allowNoop: true
    });
    if (committed.sha !== null)
        commits.push(committed.sha);
    writeCycleApplyRecord(options.patchesDir, updateCycleApplyRecord(record, { checkpoint: 'committed', regenerationCommit: committed.sha }));
    checkpoint(options, 'apply-committed');
    const stop = state.phase === 'resolve' ? 'resolve' : null;
    return result(stop === null ? 0 : 3, stop === null ? 'advanced' : 'stopped', state, stop, commits, {
        phase: state.phase,
        counts: state.artifacts
    });
}
function resolvePhase(options, state, record, locks, commits) {
    const journal = readCycleJournal(options.patchesDir, pinKey(state.targetPin));
    const resolved = runCycleResolve({
        patchesDir: options.patchesDir,
        resolution: options.resolution,
        config: options.config,
        type: options.type,
        state,
        journal,
        artifacts: resolveArtifacts(options, state, record, journal),
        locks,
        out: options.out
    });
    if (resolved.commit !== null) {
        const committed = commitCycleAtom({ ...resolved.commit, workspace: options.config.workspace?.record });
        if (committed.sha !== null)
            commits.push(committed.sha);
        checkpoint(options, 'resolve-commit-installed');
        return result(0, 'advanced', resolved.state, null, commits, { phase: 'resolve', plans: resolved.plans });
    }
    if (resolved.status !== 'complete') {
        return result(3, 'stopped', resolved.state, 'resolve', commits, { phase: 'resolve', plans: resolved.plans });
    }
    const next = transition(resolved.state, 'deps-advisory', 'inspect dependency advisory', now(options, resolved.state.updatedAt));
    writeCycleState(options.patchesDir, next);
    checkpoint(options, 'resolve-completed');
    return result(0, 'advanced', next, null, commits, { phase: next.phase });
}
function recordFromClassification(options, state, classification, previous) {
    const currentRenamePaths = renamePaths(classification);
    const retainedRenamePaths = currentRenamePaths.length === 0 &&
        previous?.checkpoint === 'preview' &&
        previous.renamePaths.length > 0 &&
        same(previous.renames, classification.renames)
        ? previous.renamePaths
        : currentRenamePaths;
    return makeCycleApplyRecord({
        sourcePin: state.sourcePin,
        targetPin: state.targetPin,
        branch: state.branch,
        createdAt: previous?.createdAt ?? commitTimestamp(now(options, state.updatedAt)),
        classifications: classification.classifications,
        causes: classification.causes,
        buckets: classification.buckets,
        renames: classification.renames,
        renamePaths: retainedRenamePaths,
        regenerationPaths: [],
        reviewToken: null,
        reviewStop: null,
        checkpoint: 'preview',
        renameParent: previous?.renameParent ?? head(options.patchesDir),
        renameCommit: null,
        regenerationParent: null,
        regenerationCommit: null
    });
}
function baseClassifyOptions(options, state) {
    const references = renameReferencePaths(options.patchesDir, ownedRootsOf(options.type, options.config.typeConfig, {
        treeDir: options.resolution.path,
        pinSha: options.config.pin.sha
    }));
    return {
        patchesDir: options.patchesDir,
        treeDir: options.resolution.path,
        config: options.config,
        type: options.type,
        state,
        contractTestPaths: references.contractTests,
        ownPaths: references.own
    };
}
function renamePaths(resultValue) {
    const paths = [];
    for (const plan of resultValue.renameBatch.plans) {
        for (const operation of plan.operations) {
            if (operation.kind === 'replace')
                paths.push(operation.file);
            else
                paths.push(operation.from, operation.to);
        }
    }
    for (const item of resultValue.classifications) {
        if (item.kind === 'resource' && resultValue.renames.some((rename) => rename.to === item.targetPath)) {
            paths.push(RESOURCE_MAP_PATH);
        }
    }
    return byteSorted(paths);
}
function regenerationPaths(record) {
    return record.regenerationPaths;
}
function artifactClassifications(items) {
    return items.filter((item) => item.kind !== 'resource');
}
function appendAutomaticJournal(root, state, record) {
    const latest = new Map(readCycleJournal(root, pinKey(state.targetPin)).map((entry) => [entry.artifact, entry]));
    for (const outcome of ['shifted', 'merged', 'target-renamed']) {
        for (const artifact of state.artifacts[outcome]) {
            const causeEntry = record.causes.find((item) => item.artifactPath === artifact);
            if (causeEntry === undefined)
                throw ckError('ARTIFACT-BROKEN', `${artifact}: automatic outcome has no immutable cause`);
            const cause = causeEntry.cause ?? { sha: 'none', approx: true };
            const existing = latest.get(artifact);
            if (existing !== undefined) {
                if (existing.outcome !== outcome || existing.cause.sha !== cause.sha || existing.cause.approx !== cause.approx)
                    throw ckError('LOG-INCOMPLETE', `${artifact}: existing journal proof conflicts with automatic classification`);
                continue;
            }
            appendCycleJournalEntry(root, pinKey(state.targetPin), {
                codkitCycleJournal: 1,
                ts: record.createdAt,
                artifact,
                outcome,
                resolution: 'regenerated automatically from the complete three-way classification',
                cause,
                by: JOURNAL_ACTOR,
                verified: [{ command: 'codkit cycle continue (classification and regeneration)', exitCode: 0 }]
            });
        }
    }
}
function dependencyScopeOf(targetPath, declaredPnpmLocks) {
    const dirOf = (path) => {
        const slash = path.lastIndexOf('/');
        return slash < 0 ? '' : path.slice(0, slash);
    };
    if (isPnpmLockTarget(targetPath) || isPnpmWorkspaceTarget(targetPath) || isNpmLockTarget(targetPath))
        return dirOf(targetPath);
    if (isPackageManifestTarget(targetPath)) {
        const resolved = resolvePnpmLockForManifest(targetPath, declaredPnpmLocks);
        return resolved === null ? dirOf(targetPath) : dirOf(resolved.lockTarget);
    }
    return null;
}
function resolveArtifacts(options, state, record, journal) {
    const classifications = new Map(record.classifications.map((item) => [item.artifactPath, item]));
    const causes = new Map(record.causes.map((item) => [item.artifactPath, item.cause ?? { sha: 'none', approx: true }]));
    const latest = new Map(journal.map((entry) => [entry.artifact, entry]));
    const inventory = buildInventory(options.patchesDir, options.type, { config: options.config });
    const entries = new Map(inventory.entries.map((entry) => [entry.artifact, entry]));
    const declaredPnpmLocks = options.type.layers.overlayTargets
        .filter((target) => target.pnpmLockfile === true)
        .map((target) => target.path);
    const currentOverlays = loadOverlays(options.patchesDir);
    const newOverlays = currentOverlays.filter((overlay) => !classifications.has(overlay.artifactPath));
    return RESOLVE_OUTCOMES.flatMap((outcome) => state.artifacts[outcome].map((artifactPath) => {
        const item = classifications.get(artifactPath);
        const kind = outcome === 'contract-failed' ? 'contract' : (item?.kind ?? 'contract');
        const scope = item?.kind === 'overlay' && (outcome === 'conflict' || outcome === 'target-deleted')
            ? dependencyScopeOf(item.targetPath, declaredPnpmLocks)
            : null;
        const pairedPaths = scope === null
            ? []
            : [
                ...record.classifications
                    .filter((candidate) => candidate.kind === 'overlay' &&
                    (candidate.outcome === 'conflict' || candidate.outcome === 'target-deleted') &&
                    dependencyScopeOf(candidate.targetPath, declaredPnpmLocks) === scope)
                    .map((candidate) => candidate.artifactPath),
                ...newOverlays
                    .filter((overlay) => dependencyScopeOf(overlay.target, declaredPnpmLocks) === scope)
                    .map((overlay) => overlay.artifactPath)
            ];
        const patchesPaths = byteSorted([
            ...(kind === 'contract' && artifactPath === OWN_MANIFEST_PATH ? ownContractPaths(options.patchesDir) : [artifactPath]),
            ...(kind === 'resource' ? [RESOURCE_MAP_PATH] : []),
            ...pairedPaths
        ]);
        const proof = latest.get(artifactPath);
        const snapshots = kind === 'patch' && outcome === 'conflict' && fileDigest(options.patchesDir, artifactPath) !== null
            ? undefined
            : patchesPaths.map((path) => ({ path, sha256: fileDigest(options.patchesDir, path) }));
        return {
            artifactPath,
            artifactId: item?.artifactId ?? entries.get(artifactPath)?.id ?? artifactPath,
            kind,
            outcome,
            cause: causes.get(artifactPath) ?? proof?.cause ?? { sha: state.targetPin.sha, approx: true },
            ...(item === undefined ? {} : { targetPath: item.targetPath }),
            patchesPaths,
            ...(snapshots === undefined ? {} : { patchsetSnapshots: snapshots })
        };
    }));
}
/** The directory of the own units in the patch set. */
const OWN_DELTA_DIR = OWN_MANIFEST_PATH.slice(0, OWN_MANIFEST_PATH.lastIndexOf('/'));
/**
 * ##CYCLE-OWN-CONTRACT-FIX: what a fix of an own unit's failed contract may
 * change - the own manifest, or any file of the own units, a guard test among
 * them - as far as it is changed now. The resolve commit takes exactly these
 * paths; with nothing changed the manifest alone stays the answer, so the plan
 * still asks for a change instead of finding the fix complete.
 */
function ownContractPaths(patchesDir) {
    const status = runGit({ args: ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', OWN_DELTA_DIR], cwd: patchesDir });
    if (status.status !== 0)
        throw ckError('ARTIFACT-BROKEN', `cannot read the changes of ${OWN_DELTA_DIR} in the patch set`);
    const changed = porcelainZEntries(status.stdout).map((entry) => entry.path);
    return changed.length === 0 ? [OWN_MANIFEST_PATH] : changed;
}
function transition(state, phase, nextAction, updatedAt) {
    return cycleStateSchema.parse({ ...state, phase, nextAction, updatedAt });
}
function now(options, minimum) {
    const source = options.now ?? options.dependencies?.now ?? (() => new Date());
    const observed = source().getTime();
    const floor = minimum === undefined ? Number.NEGATIVE_INFINITY : Date.parse(minimum) + 1;
    return new Date(Math.max(observed, floor)).toISOString();
}
function commitTimestamp(timestamp) {
    return new Date(Math.ceil(Date.parse(timestamp) / 1000) * 1000).toISOString();
}
function head(root) {
    const found = runGit({ args: ['rev-parse', '--verify', 'HEAD^{commit}'], cwd: root });
    const sha = found.stdout.trim();
    if (found.status !== 0 || !/^[0-9a-f]{40}$/.test(sha))
        throw ckError('CONFIG', 'cannot resolve exact cycle HEAD');
    return sha;
}
function assertRecordIdentity(root, state, record) {
    if (record === null)
        return;
    if (record.branch !== state.branch || !same(record.sourcePin, state.sourcePin) || !same(record.targetPin, state.targetPin))
        throw ckError('ARTIFACT-BROKEN', `${CYCLE_APPLY_RECORD_PATH}: identity differs from cycle state`);
    const phases = {
        preview: ['apply'],
        classified: ['renames'],
        materialized: ['renames', 'regen'],
        regenerated: ['regen', 'resolve', 'deps-advisory'],
        committed: ['resolve', 'deps-advisory', 'stabilize', 'done']
    };
    if (!phases[record.checkpoint].includes(state.phase))
        throw ckError('ARTIFACT-BROKEN', `${CYCLE_APPLY_RECORD_PATH}: checkpoint differs from phase`);
    const expected = record.checkpoint === 'preview' || record.checkpoint === 'classified'
        ? record.renameParent
        : record.checkpoint === 'committed'
            ? (record.regenerationCommit ?? record.regenerationParent)
            : record.regenerationParent;
    if (expected === null)
        throw ckError('ARTIFACT-BROKEN', `${CYCLE_APPLY_RECORD_PATH}: checkpoint has no HEAD evidence`);
    const relation = runGit({ args: ['merge-base', '--is-ancestor', expected, 'HEAD'], cwd: root });
    if (relation.status !== 0)
        throw ckError('ARTIFACT-BROKEN', `${CYCLE_APPLY_RECORD_PATH}: recorded commit is not an ancestor of HEAD`);
}
function reconcileClassifiedState(root, state, record) {
    if (record?.checkpoint !== 'classified')
        return state;
    if (record.branch !== state.branch || !same(record.sourcePin, state.sourcePin) || !same(record.targetPin, state.targetPin))
        throw ckError('ARTIFACT-BROKEN', `${CYCLE_APPLY_RECORD_PATH}: classified endpoint identity differs`);
    const expected = classifiedStateFrom(state, record);
    if (state.phase === 'apply') {
        writeCycleState(root, expected);
        return expected;
    }
    if (state.phase !== 'renames' || !same(state, expected))
        throw ckError('ARTIFACT-BROKEN', `${CYCLE_APPLY_RECORD_PATH}: classified state endpoint is inconsistent`);
    return state;
}
function classifiedStateFrom(state, record) {
    return cycleStateSchema.parse({
        ...state,
        phase: 'renames',
        nextAction: 'commit accepted renames and materialize the classified target tree',
        updatedAt: record.createdAt,
        artifacts: record.buckets,
        renames: record.renames
    });
}
function matchesReviewState(state, preview, nextAction) {
    return (state.phase === 'apply' &&
        state.transaction === null &&
        state.nextAction === nextAction &&
        same(state.artifacts, preview.buckets) &&
        same(state.renames, preview.renames));
}
function same(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
}
function requireRecord(record) {
    if (record === null)
        throw ckError('ARTIFACT-BROKEN', `cycle phase requires ${CYCLE_APPLY_RECORD_PATH}`);
    return record;
}
function journalRelativePath(tag) {
    return `cycle/log/${tag}.jsonl`;
}
function checkpoint(options, name) {
    options.dependencies?.checkpoint?.(name);
}
function previewToken(preview) {
    const json = JSON.stringify(preview, (_key, value) => value instanceof Uint8Array ? { codkitBytesBase64: Buffer.from(value).toString('base64') } : value);
    return createHash('sha256').update(json).digest('hex');
}
function result(exitCode, status, state, stop, commitShas, data) {
    return { exitCode, status, state, stop, commitShas: [...commitShas], data: toJson(data) };
}
