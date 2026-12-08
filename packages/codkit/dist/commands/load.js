/** @scope spec://codkit/modules/codkit/PROP-007#root */
// codkit load - bring the fork tree to the pin and put the delta on it.
// Contract: PROP-007 sec. 5 (##CMD-LOAD); algorithm: PROP-008 sec. 3. The name
// `sync` is reserved for the future two-way save+load command; until then it is
// a plain usage error in main.ts.
//
// This command is the one a developer runs every day, so its two guarantees
// matter more than its features: it never destroys work that was not extracted
// back into patchset (the drift guard), and running it twice costs nothing (the
// fast path of PROP-006 sec. 1). `--discard` (D11) is the one sanctioned way to
// give up the commit half of that guarantee: the loss is named in advance, the
// dropped line stays reachable under refs/codkit/consumed/, and a non-interactive
// run may not make the decision at all. Together with `--fresh` the same flag
// gives up the working-tree edits of tracked upstream files that carry no marker
// block (PROP-007 ##CMD-LOAD-DISCARD-WORKTREE): building the tree writes an
// artifact over such a file, and returning to dev mode must not require a git
// command typed by hand inside a managed tree. Every dropped path is printed as
// `discard <path>` before the first write.
//
// Cloning is not a side effect of a typo: a missing tree is an error unless
// --clone-if-missing says otherwise, and even then --ci refuses, because a
// container run must never start downloading gigabytes.
import { EXIT_ENVIRONMENT, commandFlagGiven, commandFlagValue, forkResolution, requireProjectType } from '../lib/command.js';
import { treeId } from '../lib/fingerprint.js';
import { withLock } from '../lib/lock.js';
import { ckError } from '../lib/messages.js';
import { formatForkTreeLine, refreshResolution } from '../lib/paths.js';
import { inputsOnThisMachine } from '../lib/inputsDeclaration.js';
import { runSync } from '../lib/syncEngine.js';
import { cloneForkTree } from './clone.js';
import { deliverInputs, produceInputs, warnInputEdits } from '../lib/inputsTree.js';
import { assertUpstreamLocalExists, isExternalHttpFenced } from '../lib/upstreamSource.js';
const FRESH = '--fresh';
const DRY_RUN = '--dry-run';
const CLONE_IF_MISSING = '--clone-if-missing';
const DISCARD = '--discard';
const INPUTS = '--inputs';
const NO_INPUTS = '--no-inputs';
const INPUTS_ONLY = '--inputs-only';
async function run(ctx) {
    // Before anything is resolved or read: a non-interactive run must never
    // decide on its own to drop somebody's work (D11). The flag names a loss, and
    // naming a loss is an interactive act.
    const discard = commandFlagGiven(ctx.commandFlags, DISCARD);
    if (discard && ctx.flags.ci) {
        throw ckError('CONFIG', 'load --discard drops fork-tree commits on purpose, and a --ci run must not make that decision', 'run codkit save to keep the commits, or codkit load --discard interactively');
    }
    let resolution = forkResolution(ctx);
    ctx.out.setForkTree(resolution.path, resolution.source);
    ctx.out.info(formatForkTreeLine(resolution));
    if (resolution.warning !== null) {
        ctx.out.warn(resolution.warning);
    }
    const config = requireConfig(ctx.config);
    const fresh = commandFlagGiven(ctx.commandFlags, FRESH);
    const dryRun = commandFlagGiven(ctx.commandFlags, DRY_RUN);
    const inputs = inputModeOf(ctx);
    const inputsOnly = commandFlagGiven(ctx.commandFlags, INPUTS_ONLY);
    if (inputsOnly && (inputs === null || fresh || discard || commandFlagGiven(ctx.commandFlags, CLONE_IF_MISSING)))
        throw ckError('CONFIG', '--inputs-only requires an existing tree and an input mode, without --fresh, --discard or --clone-if-missing');
    if (!resolution.exists && commandFlagGiven(ctx.commandFlags, CLONE_IF_MISSING)) {
        const cloned = cloneMissingTree(ctx, resolution, config);
        if (cloned !== null) {
            return cloned;
        }
        // The path exists now: resolve again so the tree id is the realpath.
        resolution = refreshResolution(resolution);
        ctx.out.setForkTree(resolution.path, resolution.source);
    }
    // The lock is keyed by the tree, so two patchset checkouts driving the same
    // tree exclude each other, and one patchset driving two trees does not.
    return withLock(ctx.patchesDir, treeId(resolution.path), 'load', () => {
        if (inputsOnly) {
            const preflight = runSync({
                patchesDir: ctx.patchesDir,
                resolution,
                config,
                type: requireProjectType(ctx),
                out: ctx.out,
                fresh: false,
                dryRun: true,
                verbose: ctx.flags.verbose
            });
            if (preflight.exitCode !== 0) {
                report(ctx, preflight, { fresh: false, dryRun: true, discard: false });
                return preflight.exitCode;
            }
            const declared = inputsOnThisMachine(ctx.patchesDir, config.inputs ?? []);
            let delivered = [];
            if (!dryRun) {
                warnInputEdits(resolution.path, declared, ctx.out);
                const produced = produceInputs({
                    treeDir: resolution.path,
                    inputs: declared,
                    mode: inputs,
                    rebuild: false,
                    out: ctx.out,
                    verbose: ctx.flags.verbose
                });
                delivered = deliverInputs({ treeDir: resolution.path, produced, out: ctx.out });
            }
            ctx.out.setData({ status: dryRun ? 'dry-run' : 'inputs-refreshed', inputs: delivered.map((input) => ({ ...input })) });
            return 0;
        }
        const result = runSync({
            patchesDir: ctx.patchesDir,
            resolution,
            config,
            type: requireProjectType(ctx),
            out: ctx.out,
            fresh,
            dryRun,
            verbose: ctx.flags.verbose,
            offline: isExternalHttpFenced(ctx.flags, ctx.upstreamSource ?? null),
            discardTreeCommits: discard,
            discardWorktreeEdits: discard && fresh,
            ...(inputs === null ? {} : { inputs }),
            // PROP-008 ##DRIFT-GUARD-PREDICATE: `load` is the one command
            // that passes over a materialization nobody declares any more
            // (modules/vscode/PROP-002 ##OWN-EXTENSION-STRANDED). It is set here rather
            // than inside the engine because it is a property of the
            // command, not of the run: every other caller of the engine
            // keeps the rule about a new file in the upstream zone.
            passStrandedExtensions: true
        });
        report(ctx, result, { fresh, dryRun, discard });
        return result.exitCode;
    }, (text) => {
        ctx.out.warn(text);
    });
}
/**
 * PROP-007 ##CMD-LOAD-INPUTS: the source of the inputs of this load - the
 * working tree of each input's repository unless `--inputs pinned` asks for the
 * pinned commits, the way `ci` and `publish` take them; `--no-inputs` delivers
 * none and leaves what the tree carries as it is. Null means none.
 */
function inputModeOf(ctx) {
    const named = commandFlagValue(ctx.commandFlags, INPUTS);
    if (commandFlagGiven(ctx.commandFlags, NO_INPUTS)) {
        if (named !== null)
            throw ckError('CONFIG', `${INPUTS} and ${NO_INPUTS} contradict each other`, 'give one of them');
        return null;
    }
    if (named === null || named === 'working')
        return 'working';
    if (named === 'pinned')
        return 'pinned';
    throw ckError('CONFIG', `${INPUTS} takes working or pinned, got ${named}`, `example: codkit load ${INPUTS} pinned`);
}
function requireConfig(config) {
    if (config === null) {
        throw ckError('CONFIG', 'codkit.json was not found in the patchset root: load needs the pin and the delta of this repository', 'run load from a patchset checkout that carries codkit.json');
    }
    return config;
}
/**
 * --clone-if-missing. Returns an exit code when the command is finished (the
 * clone failed or is forbidden), or null when the tree is now in place.
 */
function cloneMissingTree(ctx, resolution, config) {
    const upstream = ctx.upstreamSource ?? null;
    if ((ctx.flags.ci || ctx.flags.offline === true) && upstream?.kind !== 'local') {
        const mode = ctx.flags.offline === true ? '--offline' : '--ci';
        ctx.out.addError({
            code: 'NET-FORBIDDEN',
            message: `the fork tree is missing and --clone-if-missing needs the network, which ${mode} forbids`,
            hint: `pass --upstream-local <path> to clone offline from a local mirror, or clone it beforehand: codkit clone --fork-dir ${resolution.path}`
        });
        return EXIT_ENVIRONMENT;
    }
    let source = null;
    if (upstream?.kind === 'local') {
        assertUpstreamLocalExists(upstream.path);
        source = upstream.path;
    }
    else if (upstream?.kind === 'mirror') {
        source = upstream.url;
    }
    else {
        source = config.publishRemoteUrl;
    }
    if (source === null || source === '') {
        throw ckError('CONFIG', `the fork tree ${resolution.path} does not exist and no upstream clone source is configured`, 'pass --upstream-local <path> or --upstream-mirror <url>, or run: codkit clone --from <url>');
    }
    ctx.out.info(`fork tree is missing; cloning ${source}`);
    const failure = cloneForkTree({ path: resolution.path, source, config, out: ctx.out, upstream });
    if (failure !== null) {
        ctx.out.addError(failure);
        return EXIT_ENVIRONMENT;
    }
    return null;
}
function report(ctx, result, flags) {
    ctx.out.setData(buildData(result, flags));
}
function buildData(result, flags) {
    const data = {
        status: result.status,
        branch: result.branch,
        branchTip: result.branchTip,
        artifacts: result.artifacts,
        own: { total: result.own.total, copied: result.own.copied, removed: result.own.removed },
        changedFiles: result.changedFiles,
        dryRun: flags.dryRun
    };
    if (flags.fresh) {
        data['cleaned'] = result.cleaned;
    }
    if (flags.discard) {
        data['discarded'] = [...result.discarded];
        data['discardedRef'] = result.discardedRef;
        data['discardedPaths'] = [...result.discardedPaths];
    }
    if (result.dirtyFiles.length > 0) {
        data['dirtyFiles'] = [...result.dirtyFiles];
    }
    if (result.broken.length > 0) {
        data['brokenArtifacts'] = [...result.broken];
    }
    if (result.fastPathReason !== null) {
        data['fastPathReason'] = result.fastPathReason;
    }
    // PROP-008 ##WORKTREE-DELTA-BYTES: the files whose converted bytes this run put back.
    if (result.restoredBytes.length > 0) {
        data['restoredBytes'] = [...result.restoredBytes];
    }
    // PROP-008 ##INPUTS-LOAD: what each input delivered.
    if (result.inputs.length > 0) {
        data['inputs'] = result.inputs.map((input) => ({ ...input }));
    }
    // PROP-007 ##CMD-LOAD-BUNDLES: what the run did about each bundle.
    if (result.bundles.length > 0) {
        data['bundles'] = result.bundles.map((bundle) => ({ ...bundle }));
    }
    return data;
}
export const loadCommand = {
    name: 'load',
    summary: 'bring the fork tree to the pin and apply the delta',
    configMode: 'load',
    maxArgs: 0,
    commandFlags: [FRESH, DRY_RUN, CLONE_IF_MISSING, DISCARD, INPUTS, NO_INPUTS, INPUTS_ONLY],
    run
};
