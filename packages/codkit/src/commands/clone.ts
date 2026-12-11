/** @scope spec://codkit/modules/codkit/PROP-007#root */
import { pinKey } from '../lib/pinIdentity.ts';
// codkit clone - bring the fork tree into an empty directory and set it to the pin.
// Contract: PROP-007 sec. 4 (##CMD-CLONE).
//
// This is the only command in codkit allowed to reach the network, and only
// through the two steps that need it: `git clone` and `git lfs pull`. In --ci
// mode it refuses before doing anything at all: a container run must never
// download gigabytes because a path was mistyped.

import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CommandContext, CommandDefinition } from '../lib/command.ts';
import { EXIT_ENVIRONMENT, EXIT_OK, commandFlagValue, forkResolution, requireProjectType } from '../lib/command.ts';
import type { CodkitConfig } from '../lib/configFile.ts';
import { gitOk } from '../lib/gitx.ts';
import type { Output } from '../lib/jsonOut.ts';
import type { CkErrorPayload } from '../lib/messages.ts';
import { ckError } from '../lib/messages.ts';
import { formatForkTreeLine, refreshResolution } from '../lib/paths.ts';
import type { ForkDirResolution } from '../lib/paths.ts';
import { checkTree, formatCheckLine, resolveTreePin, treeUsesLfs } from '../lib/treeIdentity.ts';
import type { TreeIdentityResult } from '../lib/treeIdentity.ts';
import { assertUpstreamLocalExists } from '../lib/upstreamSource.ts';
import type { UpstreamSource } from '../lib/upstreamSource.ts';

const FROM = '--from';

/** What is at the target path before anything is cloned. */
type TargetState = 'absent' | 'empty' | 'occupied' | 'not-a-directory';

async function run(ctx: CommandContext): Promise<number> {
	const resolution = forkResolution(ctx);
	ctx.out.setForkTree(resolution.path, resolution.source);
	ctx.out.info(formatForkTreeLine(resolution));
	if (resolution.warning !== null) {
		ctx.out.warn(resolution.warning);
	}

	const upstream = ctx.upstreamSource ?? null;

	// Before the source, before the target, before any git call at all.
	// `--upstream-local` uses only local filesystem transport and stays allowed in --offline/--ci.
	if ((ctx.flags.ci || ctx.flags.offline === true) && upstream?.kind !== 'local') {
		const mode = ctx.flags.offline === true ? '--offline' : '--ci';
		ctx.out.addError({
			code: 'NET-FORBIDDEN',
			message: `clone needs the network and ${mode} forbids it`,
			hint: `pass --upstream-local <path> to clone offline from a local mirror, or clone outside offline/CI mode: codkit clone --fork-dir ${resolution.path}`
		});
		return EXIT_ENVIRONMENT;
	}

	const config = requireConfig(ctx.config);
	const source = pickSource(ctx, config, upstream);

	const state = inspectTarget(resolution.path);
	if (state === 'not-a-directory') {
		ctx.out.addError({
			code: 'NOT-A-REPO',
			message: `${resolution.path} exists and is not a directory`,
			hint: 'point --fork-dir at a directory that is empty or absent'
		});
		return EXIT_ENVIRONMENT;
	}
	if (state === 'occupied') {
		return reportExisting(ctx, resolution, config);
	}

	const sourceKind = upstream === null ? '' : upstream.kind === 'local' ? 'local upstream mirror ' : 'corporate upstream mirror ';
	ctx.out.info(`cloning ${sourceKind}${source} into ${resolution.path}`);
	const failure = cloneForkTree({ path: resolution.path, source, config, out: ctx.out, upstream });
	if (failure !== null) {
		ctx.out.addError(failure);
		return EXIT_ENVIRONMENT;
	}

	// Final verdict on the tree we just produced.
	const after = refreshResolution(resolution);
	ctx.out.setForkTree(after.path, after.source);
	return report(ctx, checkTree(after, config, { mode: 'read', type: requireProjectType(ctx) }), 'cloned');
}

function requireConfig(config: CodkitConfig | null): CodkitConfig {
	if (config === null) {
		throw ckError(
			'CONFIG',
			'codkit.json was not found in the patchset root: clone needs the pin to check out',
			'run clone from a patchset checkout that carries codkit.json'
		);
	}
	return config;
}

/** Resolved upstream override (`--upstream-local` / `--upstream-mirror`) outranks `--from` and `publishRemoteUrl`. */
function pickSource(ctx: CommandContext, config: CodkitConfig, upstream: UpstreamSource | null): string {
	const fromFlag = commandFlagValue(ctx.commandFlags, FROM);
	if (upstream !== null) {
		if (fromFlag !== null && fromFlag !== '') {
			throw ckError(
				'CONFIG',
				`--from cannot be combined with --upstream-${upstream.kind}`,
				'remove --from to use the isolated upstream source, or unset the upstream override'
			);
		}
		if (upstream.kind === 'local') {
			assertUpstreamLocalExists(upstream.path);
			return upstream.path;
		}
		return upstream.url;
	}
	if (fromFlag !== null && fromFlag !== '') {
		return fromFlag;
	}
	const configured = config.publishRemoteUrl;
	if (configured !== null && configured !== '') {
		return configured;
	}
	throw ckError(
		'CONFIG',
		'no clone source: --from was not given and publishRemoteUrl is null in codkit.json',
		'run: codkit --upstream-local <path> clone, codkit --upstream-mirror <url> clone, or codkit clone --from <url|path>'
	);
}

function inspectTarget(path: string): TargetState {
	if (!existsSync(path)) {
		return 'absent';
	}
	if (!statSync(path).isDirectory()) {
		return 'not-a-directory';
	}
	return readdirSync(path).length === 0 ? 'empty' : 'occupied';
}

/**
 * Idempotency (##CMD-CLONE): a directory that already holds a usable tree is a
 * success, anything else in the way is a fatal environment error.
 */
function reportExisting(ctx: CommandContext, resolution: ForkDirResolution, config: CodkitConfig): number {
	ctx.out.info(`${resolution.path} is not empty; checking what is in it`);
	return report(ctx, checkTree(resolution, config, { mode: 'read', type: requireProjectType(ctx) }), 'already-present');
}

function report(ctx: CommandContext, result: TreeIdentityResult, outcome: 'cloned' | 'already-present'): number {
	for (const check of result.checks) {
		ctx.out.info(formatCheckLine(check));
	}
	ctx.out.setData({
		checks: result.checks.map((check) => ({ id: check.id, name: check.name, ok: check.ok })),
		outcome
	});
	if (result.fatal !== null) {
		ctx.out.addError(result.fatal.toPayload());
		return EXIT_ENVIRONMENT;
	}
	ctx.out.info(outcome === 'cloned' ? 'clone complete' : 'already present');
	return EXIT_OK;
}

/**
 * Clone, check out the pin, fetch LFS content. Shared with `load
 * --clone-if-missing` so that there is one implementation of "materialize the
 * fork tree", not two. Returns the diagnosis when it fails, null on success.
 */
export function cloneForkTree(options: {
	readonly path: string;
	readonly source: string;
	readonly config: CodkitConfig;
	readonly out: Output;
	readonly upstream?: UpstreamSource | null;
}): CkErrorPayload | null {
	const { path, source, config, out } = options;
	const upstream = options.upstream ?? null;
	cloneInto(path, source, upstream);

	// A source that does not carry this history leaves the pin outside the
	// clone; say so here rather than letting `checkout` fail with git's wording.
	const resolved = resolveTreePin(path, config);
	if (resolved === null) {
		return {
			code: 'PIN-UNREACHABLE',
			message: `the clone does not contain pin ${pinKey(config.pin)}@${config.pin.sha}`,
			hint: `check that ${source} carries the upstream history this patchset tracks`
		};
	}

	const checkoutSha = resolved.localSha;
	gitOk(
		{ args: ['checkout', '--detach', checkoutSha], cwd: path },
		{
			code: 'PIN-UNREACHABLE',
			message: `cannot check out pin ${pinKey(config.pin)}@${checkoutSha}`,
			hint: `run: git -C ${path} checkout --detach ${checkoutSha}`
		}
	);
	out.info(
		`checked out ${pinKey(config.pin)}@${checkoutSha.slice(0, 8)} (detached)${resolved.mode === 'hydrated-mirror' ? ' [hydrated-mirror]' : ''}`
	);

	pullLfs(path, checkoutSha, out, upstream);
	return null;
}

/**
 * The clone is always full: the identity of the tree is decided by reachability
 * of the upstream anchor commit (PROP-008 ##ID-CHECK-ORIGIN), and a shallow
 * clone has no root commit to reach, so no shallow window is offered at all
 * (PROP-007 sec. 4).
 */
function cloneInto(path: string, source: string, upstream: UpstreamSource | null): void {
	// git creates the leaf directory but not its parents.
	const parent = dirname(path);
	mkdirSync(parent, { recursive: true });

	const gitOptions =
		upstream?.kind === 'local'
			? {
					args: ['clone', '--no-checkout', '--no-recurse-submodules', '--', upstream.path, path],
					cwd: parent,
					localTransportOnly: true
				}
			: upstream?.kind === 'mirror'
				? {
						args: ['-c', 'http.followRedirects=false', 'clone', '--no-checkout', '--no-recurse-submodules', '--', upstream.url, path],
						cwd: parent,
						netAllowed: true
					}
				: {
						args: ['clone', '--no-checkout', '--', source, path],
						cwd: parent,
						netAllowed: true
					};

	gitOk(gitOptions, {
		code: 'NOT-UPSTREAM',
		message: `cannot clone ${source}`,
		hint: 'check the source URL or path, and that you have access to it'
	});
}

/** LFS is only set up when the tree actually tracks paths with it. */
function pullLfs(path: string, pinSha: string, out: Output, upstream: UpstreamSource | null): void {
	if (!treeUsesLfs(path, pinSha)) {
		out.info('git-lfs: nothing tracked in this tree, skipping');
		return;
	}
	gitOk(
		{ args: ['lfs', 'install', '--local', '--skip-repo'], cwd: path },
		{
			code: 'LFS',
			message: `cannot configure git-lfs in ${path}`,
			hint: 'install git-lfs (https://git-lfs.com) and re-run codkit clone'
		}
	);
	const lfsOptions =
		upstream?.kind === 'local'
			? {
					args: ['-c', `lfs.url=${pathToFileURL(upstream.path).href}`, 'lfs', 'pull'],
					cwd: path,
					localTransportOnly: true
				}
			: upstream?.kind === 'mirror'
				? {
						args: ['-c', 'http.followRedirects=false', '-c', `lfs.url=${upstream.url}`, 'lfs', 'pull'],
						cwd: path,
						netAllowed: true
					}
				: {
						args: ['lfs', 'pull'],
						cwd: path,
						netAllowed: true
					};
	gitOk(lfsOptions, {
		code: 'LFS',
		message: `cannot fetch git-lfs content into ${path}`,
		hint: `run: git -C ${path} lfs pull`
	});
	out.info('git-lfs: content fetched');
}

export const cloneCommand: CommandDefinition = {
	name: 'clone',
	summary: 'clone the upstream fork tree into the resolved path and check out the pin',
	configMode: 'load',
	maxArgs: 0,
	commandFlags: [FROM],
	run
};
