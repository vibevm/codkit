/** @scope spec://codkit/modules/codkit/PROP-008#root */
// Fork-tree identity and fitness checks (PROP-008 sec. 2, the check order is normative).
//
// The tree codkit works on is not "some directory": it must be a git work tree
// carrying the upstream history this patchset tracks. The checks run in a
// fixed order and the first fatal one stops the sequence, so a wrong path is
// diagnosed as a wrong path and never as a mysterious later failure.
//
// Nothing here writes to the tree in 'read' mode, and nothing here reaches the
// network: every git call goes through gitx with netAllowed left at false.

import { accessSync, constants, closeSync, existsSync, mkdirSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FingerprintFiles, ProjectType, TreeFingerprint } from '@codkit/type-api';
import type { CodkitConfig } from './configFile.ts';
import { readContainedFile } from './containedFile.ts';
import { runGit } from './gitx.ts';
import { computeHydratedTreeDigest } from './hydratedTree.ts';
import type { CkError } from './messages.ts';
import { ckError } from './messages.ts';
import { ownedRootsOf, ownedTreePrefixes } from './ownedRoots.ts';
import { deliveredExtensionTargets } from './cycleOwnedDirt.ts';
import { deliveredInputTargets } from './inputsTree.ts';
import type { OwnedRoot } from './ownedRoots.ts';
import type { ForkDirResolution } from './paths.ts';
import { pinKey } from './pinIdentity.ts';
import { createUpstreamBaseContext } from './upstreamBase.ts';

export type PinResolutionMode = 'canonical' | 'hydrated-mirror';

export type ResolvedTreePin = {
	readonly mode: PinResolutionMode;
	readonly canonicalSha: string;
	readonly localSha: string;
	readonly canonicalAnchor: string;
	readonly localAnchor: string | null;
	readonly hydratedTreeDigest?: string;
};

type HydratedMirrorLookup = { readonly ok: true; readonly resolved: ResolvedTreePin } | { readonly ok: false; readonly reason: string };

const hydratedResolutionCache = new Map<string, HydratedMirrorLookup>();

export type TreeCheckId = 'repo' | 'upstream' | 'pin' | 'fingerprints' | 'upstream-base' | 'lfs' | 'write' | 'clean';

export type TreeCheck = {
	readonly id: TreeCheckId;
	/** Human-readable name, printed by `check-tree` and carried in --json. */
	readonly name: string;
	readonly ok: boolean;
	/** What was actually observed; printed in parentheses after the name. */
	readonly info?: string;
};

export type CheckTreeOptions = {
	/**
	 * 'read' - the caller only reads the tree, so the write probe is not run;
	 * 'write' - the caller is about to modify the tree (PROP-008 ##ID-CHECK-WRITE:
	 * a permission failure must surface before work starts, not halfway through).
	 */
	readonly mode: 'read' | 'write';
	/** Run the cleanliness check (PROP-008 ##ID-CHECK-CLEAN). */
	readonly requireClean?: boolean;
	/**
	 * The patch set whose deliveries the tree carries. Only the cleanliness
	 * check reads it: an exact delivery of a declared own extension
	 * (modules/vscode/PROP-002 ##OWN-EXTENSION-UNIT) or of an input
	 * (##INPUTS-LOAD) is a runtime copy of the delta, not dirt - the way
	 * `status` and the upgrade cycle read it. Without it only the owned
	 * directories are taken into account.
	 */
	readonly patchesDir?: string;
	/** Where a warning of the cleanliness check goes (an inputs stamp that does not read). */
	readonly onWarn?: (text: string) => void;
	/**
	 * The project type of the patch set, which is what states the fingerprints
	 * of a healthy tree of its family (PROP-008 ##ID-CHECK-FINGERPRINTS). The
	 * engine reads them as data and states none of them itself. A caller with
	 * no type in reach - only one that has no patch set at all - leaves it out,
	 * and the family check is then not run rather than guessed.
	 */
	readonly type?: ProjectType;
};

export type TreeIdentityResult = {
	/** The checks that ran, in spec order; the list stops at the first fatal one. */
	readonly checks: readonly TreeCheck[];
	/** The first fatal condition (exit 2), or null when none was hit. */
	readonly fatal: CkError | null;
	/** Present when the cleanliness check ran: paths dirty outside the own directory. */
	readonly dirtyFiles?: readonly string[];
	/** Resolved canonical or hydrated-mirror pin once steps 2-3 succeed. */
	readonly resolvedPin?: ResolvedTreePin;
};

/** First bytes of a git-lfs pointer file (PROP-008 ##ID-CHECK-LFS). */
export const LFS_POINTER_MARKER = 'version https://git-lfs.github.com/spec/v1';

/** How many LFS paths are sampled for pointer content. */
const LFS_SAMPLE_SIZE = 3;

const CHECK_NAMES: Readonly<Record<TreeCheckId, string>> = {
	repo: 'git repository',
	upstream: 'upstream origin',
	pin: 'pin reachable',
	fingerprints: 'family fingerprints',
	'upstream-base': 'upstream base layer',
	lfs: 'git-lfs content',
	write: 'write access',
	clean: 'clean working tree'
};

/**
 * Resolve how `config.pin` maps onto `tree`: directly via `config.pin.sha`
 * (`canonical`), or via `refs/tags/<pin.tag>` verified against
 * `config.pin.hydratedTreeDigest` on a no-LFS mirror (`hydrated-mirror`).
 */
export function resolveTreePin(tree: string, config: CodkitConfig): ResolvedTreePin | null {
	if (objectExists(tree, config.pin.sha)) {
		return {
			mode: 'canonical',
			canonicalSha: config.pin.sha,
			localSha: config.pin.sha,
			canonicalAnchor: config.upstreamAnchorCommit,
			localAnchor: objectExists(tree, config.upstreamAnchorCommit) ? config.upstreamAnchorCommit : null
		};
	}
	const hydrated = tryResolveHydratedMirror(tree, config);
	return hydrated.ok ? hydrated.resolved : null;
}

/** Local commit SHA representing `config.pin` inside `tree` (falls back to canonical SHA). */
export function localPinShaOf(tree: string, config: CodkitConfig): string {
	return resolveTreePin(tree, config)?.localSha ?? config.pin.sha;
}

/**
 * Refuse pin-mutating upgrade commands (`cycle`, `rebase-onto-pin`) on a
 * hydrated no-LFS mirror: rewritten commit SHAs must never enter `codkit.json`
 * or `# cause:` headers.
 */
export function assertCanonicalPinForUpgrade(tree: string, config: CodkitConfig, commandName: string): void {
	const resolved = resolveTreePin(tree, config);
	if (resolved !== null && resolved.mode === 'hydrated-mirror') {
		throw ckError(
			'CONFIG',
			`${commandName} cannot run on a hydrated no-LFS mirror (${pinKey(config.pin)}@${shortSha(resolved.localSha)} is a rewritten mirror of canonical ${shortSha(resolved.canonicalSha)})`,
			'run upgrade cycles and rebase-onto-pin against a canonical upstream tree with unmodified commit SHAs'
		);
	}
}

function tryResolveHydratedMirror(tree: string, config: CodkitConfig): HydratedMirrorLookup {
	const expectedDigest = config.pin.hydratedTreeDigest;
	const tag = config.pin.tag;
	if (expectedDigest === undefined || tag === null) {
		return { ok: false, reason: 'no hydratedTreeDigest declared for this pin' };
	}
	const tagResolved = runGit({ args: ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`], cwd: tree });
	if (tagResolved.status !== 0) {
		return { ok: false, reason: `tag refs/tags/${tag} is not present in ${tree}` };
	}
	const localSha = tagResolved.stdout.trim();
	const cacheKey = `${tree}\0${config.pin.sha}\0${localSha}\0${expectedDigest}`;
	const cached = hydratedResolutionCache.get(cacheKey);
	if (cached !== undefined) {
		return cached;
	}
	const store = (entry: HydratedMirrorLookup): HydratedMirrorLookup => {
		hydratedResolutionCache.set(cacheKey, entry);
		return entry;
	};
	if (treeUsesLfs(tree, localSha)) {
		return store({ ok: false, reason: `tag ${tag}@${shortSha(localSha)} still uses git-lfs and cannot act as a no-LFS hydrated mirror` });
	}
	let computed;
	try {
		computed = computeHydratedTreeDigest(tree, localSha);
	} catch (error) {
		return store({
			ok: false,
			reason: `cannot compute hydrated tree digest at ${tag}@${shortSha(localSha)}: ${error instanceof Error ? error.message : String(error)}`
		});
	}
	if (computed.lfsPointerCount > 0) {
		return store({
			ok: false,
			reason: `tag ${tag}@${shortSha(localSha)} still contains ${computed.lfsPointerCount} git-lfs pointer blob(s)`
		});
	}
	if (computed.digest !== expectedDigest) {
		return store({
			ok: false,
			reason: `hydratedTreeDigest mismatch at ${tag}@${shortSha(localSha)}: expected ${expectedDigest}, got ${computed.digest}`
		});
	}
	return store({
		ok: true,
		resolved: {
			mode: 'hydrated-mirror',
			canonicalSha: config.pin.sha,
			localSha,
			canonicalAnchor: config.upstreamAnchorCommit,
			localAnchor: objectExists(tree, config.upstreamAnchorCommit) ? config.upstreamAnchorCommit : null,
			hydratedTreeDigest: computed.digest
		}
	});
}

/**
 * Run the identity checks against an already-resolved fork tree path.
 * Returns a report; it never throws for a diagnosed condition, so the caller
 * decides the exit code (PROP-007 sec. 3: fatal is 2, dirty is 1).
 */
export function checkTree(resolution: ForkDirResolution, config: CodkitConfig, options: CheckTreeOptions): TreeIdentityResult {
	const checks: TreeCheck[] = [];
	const tree = resolution.path;

	// 1. It is a git work tree at all.
	const repo = openRepo(tree);
	if (repo === null) {
		checks.push(makeCheck('repo', false));
		return {
			checks,
			fatal: ckError(
				'NOT-A-REPO',
				`${tree} is not a git work tree`,
				`run: codkit clone --fork-dir ${tree}   (or point --fork-dir at an existing fork tree)`
			)
		};
	}
	checks.push(makeCheck('repo', true, `git dir: ${repo.gitDir}`));

	// 2 & 3. Origin anchor and pin reachability (canonical fast path, or verified hydrated no-LFS mirror).
	let resolvedPin: ResolvedTreePin;
	const canonicalPresent = objectExists(tree, config.pin.sha);
	if (canonicalPresent) {
		const anchor = config.upstreamAnchorCommit;
		if (!objectExists(tree, anchor)) {
			checks.push(makeCheck('upstream', false));
			return {
				checks,
				fatal: ckError(
					'NOT-UPSTREAM',
					`the upstream anchor commit ${anchor} is not present in ${tree}`,
					'this is a git repository, but not a clone of the upstream history patchset tracks; ' +
						'point --fork-dir at the fork tree, or run: codkit clone'
				)
			};
		}
		checks.push(makeCheck('upstream', true, `anchor ${shortSha(anchor)} present`));

		const pinFatal = checkPin(tree, config, checks);
		if (pinFatal !== null) {
			return { checks, fatal: pinFatal };
		}
		resolvedPin = {
			mode: 'canonical',
			canonicalSha: config.pin.sha,
			localSha: config.pin.sha,
			canonicalAnchor: anchor,
			localAnchor: anchor
		};
	} else if (config.pin.hydratedTreeDigest !== undefined && config.pin.tag !== null) {
		const hydrated = tryResolveHydratedMirror(tree, config);
		if (!hydrated.ok) {
			const anchor = config.upstreamAnchorCommit;
			if (!objectExists(tree, anchor)) {
				checks.push(makeCheck('upstream', false));
				return {
					checks,
					fatal: ckError(
						'NOT-UPSTREAM',
						`the upstream anchor commit ${anchor} is not present in ${tree}, and hydrated no-LFS mirror check failed: ${hydrated.reason}`,
						'point --fork-dir at a canonical fork tree or a verified no-LFS mirror matching pin.hydratedTreeDigest'
					)
				};
			}
			checks.push(makeCheck('upstream', true, `anchor ${shortSha(anchor)} present`));
			checks.push(makeCheck('pin', false));
			return {
				checks,
				fatal: ckError(
					'PIN-UNREACHABLE',
					`pin ${pinKey(config.pin)}@${config.pin.sha} is not present in ${tree}, and hydrated mirror verification failed: ${hydrated.reason}`,
					`fetch canonical tag ${config.pin.tag} or ensure the no-LFS mirror matches codkit.json pin.hydratedTreeDigest`
				)
			};
		}
		resolvedPin = hydrated.resolved;
		if (resolvedPin.localAnchor !== null) {
			const descends = runGit({
				args: ['merge-base', '--is-ancestor', resolvedPin.localAnchor, resolvedPin.localSha],
				cwd: tree
			});
			if (descends.status !== 0) {
				checks.push(makeCheck('upstream', true, `anchor ${shortSha(resolvedPin.localAnchor)} present`));
				checks.push(makeCheck('pin', false));
				return {
					checks,
					fatal: ckError(
						'PIN-UNREACHABLE',
						`hydrated mirror pin ${pinKey(config.pin)}@${resolvedPin.localSha} does not descend from the upstream anchor ${resolvedPin.localAnchor}`,
						'check codkit.json against the no-LFS mirror you point at'
					)
				};
			}
			checks.push(makeCheck('upstream', true, `anchor ${shortSha(resolvedPin.localAnchor)} present`));
		} else {
			checks.push(
				makeCheck(
					'upstream',
					true,
					`canonical anchor ${shortSha(config.upstreamAnchorCommit)} rewritten by LFS removal; verified via hydratedTreeDigest`
				)
			);
		}
		checks.push(
			makeCheck(
				'pin',
				true,
				`${pinKey(config.pin)}@${shortSha(resolvedPin.localSha)} (hydrated mirror of ${shortSha(resolvedPin.canonicalSha)}, digest verified)`
			)
		);
	} else {
		const anchor = config.upstreamAnchorCommit;
		if (!objectExists(tree, anchor)) {
			checks.push(makeCheck('upstream', false));
			return {
				checks,
				fatal: ckError(
					'NOT-UPSTREAM',
					`the upstream anchor commit ${anchor} is not present in ${tree}`,
					'this is a git repository, but not a clone of the upstream history patchset tracks; ' +
						'point --fork-dir at the fork tree, or run: codkit clone'
				)
			};
		}
		checks.push(makeCheck('upstream', true, `anchor ${shortSha(anchor)} present`));

		const pinFatal = checkPin(tree, config, checks);
		if (pinFatal !== null) {
			return { checks, fatal: pinFatal };
		}
		resolvedPin = {
			mode: 'canonical',
			canonicalSha: config.pin.sha,
			localSha: config.pin.sha,
			canonicalAnchor: anchor,
			localAnchor: anchor
		};
	}

	// 4. The tree really carries a checkout of this family (the type's answer).
	const familyFatal = checkFingerprints(repo.topLevel, options.type, checks);
	if (familyFatal !== null) {
		return { checks, fatal: familyFatal };
	}

	// 4b. Secondary upstream-base verification (fork-over-fork types only).
	if (options.type?.upstreamBase?.verifyTree !== undefined) {
		const baseChecks = options.type.upstreamBase.verifyTree(createUpstreamBaseContext(repo.topLevel, resolvedPin.localSha));
		for (const item of baseChecks) {
			checks.push(makeCheck('upstream-base', item.ok, `${item.name}: ${item.detail}`));
			if (!item.ok) {
				return {
					checks,
					fatal: ckError(item.errorCode ?? 'NOT-UPSTREAM', `${item.name}: ${item.detail}`, item.hint)
				};
			}
		}
	}

	// 5. git-lfs: pointer files must never be mistaken for real content.
	const lfsFatal = checkLfs(repo.topLevel, resolvedPin.localSha, checks);
	if (lfsFatal !== null) {
		return { checks, fatal: lfsFatal };
	}

	// 6. Write access, only for callers that are about to write.
	if (options.mode === 'write') {
		const writeFatal = checkWritable(tree, repo.gitDir, checks);
		if (writeFatal !== null) {
			return { checks, fatal: writeFatal };
		}
	}

	// 7. Cleanliness, only when the command requires it.
	if (options.requireClean === true) {
		const clean = checkClean(
			repo.topLevel,
			ownedRootsOf(options.type ?? null, config.typeConfig, { treeDir: repo.topLevel, pinSha: resolvedPin.localSha }),
			deliveredTargets(repo.topLevel, config, options),
			checks
		);
		return { ...clean, resolvedPin };
	}
	return { checks, fatal: null, resolvedPin };
}

/**
 * The exact deliveries of the delta the tree carries untracked
 * (##ID-CHECK-CLEAN): the files of its declared own extensions and of its
 * inputs whose copy holds what codkit delivered. Only a caller that names the
 * patch set gets them, and the extensions only with the type that declares
 * where they are materialized.
 */
function deliveredTargets(topLevel: string, config: CodkitConfig, options: CheckTreeOptions): readonly string[] {
	if (options.patchesDir === undefined) {
		return [];
	}
	const onWarn = options.onWarn ?? ((): void => {});
	return [
		...(options.type === undefined ? [] : deliveredExtensionTargets(options.patchesDir, topLevel, options.type)),
		...deliveredInputTargets(topLevel, config.inputs ?? [], onWarn)
	];
}

/**
 * Does this tree carry LFS-tracked paths at all? `clone` uses it to decide
 * whether the lfs steps are needed; a tree without them skips them entirely.
 */
export function treeUsesLfs(tree: string, pinSha: string): boolean {
	const probe = probeLfs(tree, pinSha);
	return probe.available ? probe.paths.length > 0 : probe.trackedByAttributes;
}

/** Render one check the way `check-tree` prints it. */
export function formatCheckLine(check: TreeCheck): string {
	const verdict = check.ok ? 'ok  ' : 'fail';
	return check.info === undefined ? `${verdict} - ${check.name}` : `${verdict} - ${check.name} (${check.info})`;
}

type OpenRepo = { readonly gitDir: string; readonly topLevel: string };

/**
 * `git rev-parse --absolute-git-dir --show-toplevel` in one call: it proves the
 * path is a repository (ID-CHECK-REPO) and hands back the two locations the
 * later checks need. A bare repository has no work tree and fails here, which
 * is the right answer: codkit needs files on disk.
 */
function openRepo(tree: string): OpenRepo | null {
	if (!existsSync(tree)) {
		return null;
	}
	const result = runGit({ args: ['rev-parse', '--absolute-git-dir', '--show-toplevel'], cwd: tree });
	if (result.status !== 0) {
		return null;
	}
	const lines = result.stdout.split('\n').map((line) => line.trim());
	const gitDir = lines[0];
	const topLevel = lines[1];
	if (gitDir === undefined || gitDir === '' || topLevel === undefined || topLevel === '') {
		return null;
	}
	return { gitDir, topLevel };
}

function objectExists(tree: string, object: string): boolean {
	return runGit({ args: ['cat-file', '-e', object], cwd: tree }).status === 0;
}

function checkPin(tree: string, config: CodkitConfig, checks: TreeCheck[]): CkError | null {
	const { tag, sha } = config.pin;
	if (!objectExists(tree, sha)) {
		checks.push(makeCheck('pin', false));
		return ckError(
			'PIN-UNREACHABLE',
			`pin ${tag}@${sha} is not present in ${tree}`,
			`codkit never fetches by itself; run: git -C ${tree} fetch origin tag ${tag}`
		);
	}
	if (!objectExists(tree, `${sha}^{tree}`)) {
		checks.push(makeCheck('pin', false));
		return ckError(
			'PIN-UNREACHABLE',
			`pin ${tag}@${sha} is present as a commit in ${tree} but its tree object is not materialized locally`,
			`fetch the pin tree outside codkit, e.g.: git -C ${tree} fetch --depth=1 origin ${tag ?? sha}`
		);
	}
	const descends = runGit({
		args: ['merge-base', '--is-ancestor', config.upstreamAnchorCommit, sha],
		cwd: tree
	});
	if (descends.status !== 0) {
		checks.push(makeCheck('pin', false));
		return ckError(
			'PIN-UNREACHABLE',
			`pin ${tag}@${sha} exists in ${tree} but does not descend from the upstream anchor ` + `${config.upstreamAnchorCommit}`,
			'the pin does not belong to the history in this tree; check codkit.json against the tree you point at'
		);
	}
	checks.push(makeCheck('pin', true, `${tag}@${shortSha(sha)}`));
	return null;
}

/**
 * ##ID-CHECK-FINGERPRINTS: what the project type says proves a healthy tree of
 * its family - a manifest under a known name, a marker directory, two files
 * that have to agree on a version. The engine reads the paths and hands over
 * the bytes; every word of what they must contain is the type's answer, and a
 * type that names none has this check pass vacuously.
 */
function checkFingerprints(topLevel: string, type: ProjectType | undefined, checks: TreeCheck[]): CkError | null {
	if (type === undefined) {
		return null;
	}
	const fingerprints = type.identity.fingerprints;
	if (fingerprints.length === 0) {
		checks.push(makeCheck('fingerprints', true, `the project type ${type.id} names none`));
		return null;
	}
	const files = fingerprintFiles(topLevel, fingerprints);
	const problems: string[] = [];
	for (const fingerprint of fingerprints) {
		const problem = fingerprintProblem(topLevel, fingerprint, files);
		if (problem !== null) {
			problems.push(problem);
		}
	}
	if (problems.length > 0) {
		checks.push(makeCheck('fingerprints', false, problems[0]));
		return ckError(
			'NOT-UPSTREAM',
			`${topLevel} does not carry the tree of the project type ${type.id}: ${problems.join('; ')}`,
			`point --fork-dir at a fork of the upstream family ${type.id} describes, or declare in codkit.json the type this tree really is`
		);
	}
	checks.push(makeCheck('fingerprints', true, `${fingerprints.length} path(s) of ${type.id}`));
	return null;
}

/** The text of every file fingerprint of this family; unreadable arrives as null. */
function fingerprintFiles(topLevel: string, fingerprints: readonly TreeFingerprint[]): FingerprintFiles {
	const files = new Map<string, string | null>();
	for (const fingerprint of fingerprints) {
		if (fingerprint.kind !== 'file') {
			continue;
		}
		files.set(fingerprint.path, readFingerprintText(topLevel, fingerprint.path));
	}
	return files;
}

function readFingerprintText(topLevel: string, path: string): string | null {
	try {
		const read = readContainedFile(topLevel, path, { what: path });
		return read.state === 'absent' ? null : Buffer.from(read.bytes).toString('utf8');
	} catch {
		// A path that is a symlink, a directory or otherwise not a plain file of
		// the tree is a missing fingerprint, not a crash of check-tree.
		return null;
	}
}

/** What is wrong with one fingerprint, or null when the tree satisfies it. */
function fingerprintProblem(topLevel: string, fingerprint: TreeFingerprint, files: FingerprintFiles): string | null {
	const absolute = join(topLevel, ...fingerprint.path.split('/'));
	let stats;
	try {
		stats = statSync(absolute);
	} catch {
		return `${fingerprint.path} is missing (${fingerprint.why})`;
	}
	if (fingerprint.kind === 'directory' ? !stats.isDirectory() : !stats.isFile()) {
		return `${fingerprint.path} is not a ${fingerprint.kind} (${fingerprint.why})`;
	}
	if (fingerprint.kind !== 'file' || fingerprint.contentProblem === undefined) {
		return null;
	}
	let detail: string | null;
	try {
		detail = fingerprint.contentProblem(files);
	} catch (error) {
		detail = `cannot be read: ${error instanceof Error ? error.message : String(error)}`;
	}
	return detail === null ? null : `${fingerprint.path}: ${detail}`;
}

type LfsProbe = {
	/** git-lfs is installed and usable. */
	readonly available: boolean;
	/** Paths git-lfs reports as tracked (empty when it is unavailable). */
	readonly paths: readonly string[];
	/** Fallback verdict from `.gitattributes` at the pin, used when lfs is absent. */
	readonly trackedByAttributes: boolean;
};

/**
 * Generalized LFS detection (PROP-008 ##ID-CHECK-LFS): no path list is hard-coded.
 * `git lfs ls-files -n` is the primary source; when git-lfs itself is missing,
 * `filter=lfs` in `.gitattributes` at the pin decides whether it is required.
 */
function probeLfs(tree: string, pinSha: string): LfsProbe {
	const available = runGit({ args: ['lfs', 'version'], cwd: tree }).status === 0;
	if (!available) {
		const attributes = runGit({ args: ['show', `${pinSha}:.gitattributes`], cwd: tree });
		const trackedByAttributes = attributes.status === 0 && attributes.stdout.includes('filter=lfs');
		return { available: false, paths: [], trackedByAttributes };
	}
	const listed = runGit({ args: ['lfs', 'ls-files', '-n'], cwd: tree });
	if (listed.status !== 0) {
		return { available: true, paths: [], trackedByAttributes: false };
	}
	const paths = listed.stdout
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '');
	return { available: true, paths, trackedByAttributes: paths.length > 0 };
}

function checkLfs(topLevel: string, pinSha: string, checks: TreeCheck[]): CkError | null {
	const probe = probeLfs(topLevel, pinSha);

	if (!probe.available) {
		if (!probe.trackedByAttributes) {
			// A tree that tracks nothing with lfs does not need lfs: the check
			// passes vacuously (this is the fixture case).
			checks.push(makeCheck('lfs', true, 'no LFS-tracked paths and no git-lfs; not required'));
			return null;
		}
		checks.push(makeCheck('lfs', false));
		return ckError(
			'LFS',
			`the tree at ${topLevel} tracks paths with git-lfs (filter=lfs in .gitattributes at the pin), ` + 'but git-lfs is not installed',
			'install git-lfs (https://git-lfs.com), then run: git -C ' + topLevel + ' lfs install --local && git -C ' + topLevel + ' lfs pull'
		);
	}

	if (probe.paths.length === 0) {
		checks.push(makeCheck('lfs', true, 'no LFS-tracked paths in this tree; check passes vacuously'));
		return null;
	}

	const sample = probe.paths.slice(0, LFS_SAMPLE_SIZE);
	const pointers: string[] = [];
	let missing = 0;
	for (const relative of sample) {
		const state = classifyLfsFile(join(topLevel, relative));
		if (state === 'pointer') {
			pointers.push(relative);
		} else if (state === 'absent') {
			missing += 1;
		}
	}
	if (pointers.length > 0) {
		checks.push(makeCheck('lfs', false, `${pointers.length} of ${sample.length} sampled path(s) are pointer files`));
		return ckError(
			'LFS',
			`git-lfs content is not present in ${topLevel}: ${pointers.join(', ')} ` +
				`${pointers.length === 1 ? 'is a' : 'are'} pointer file${pointers.length === 1 ? '' : 's'}, not the real content`,
			`run: git -C ${topLevel} lfs install --local && git -C ${topLevel} lfs pull`
		);
	}
	const detail = missing === 0 ? '' : `, ${missing} not checked out`;
	checks.push(makeCheck('lfs', true, `${probe.paths.length} tracked path(s), ${sample.length} sampled${detail}`));
	return null;
}

/** Is the file on disk real content, an lfs pointer, or not there at all? */
function classifyLfsFile(absolutePath: string): 'content' | 'pointer' | 'absent' {
	// Only the first bytes are read: LFS targets are routinely tens of megabytes.
	const head = Buffer.alloc(LFS_POINTER_MARKER.length);
	let handle: number;
	try {
		handle = openSync(absolutePath, 'r');
	} catch {
		return 'absent';
	}
	try {
		const read = readSync(handle, head, 0, head.length, 0);
		return read === head.length && head.toString('utf8') === LFS_POINTER_MARKER ? 'pointer' : 'content';
	} finally {
		closeSync(handle);
	}
}

function checkWritable(tree: string, gitDir: string, checks: TreeCheck[]): CkError | null {
	const scratch = join(gitDir, 'codkit');
	const probe = join(scratch, '.write-probe');
	try {
		accessSync(tree, constants.W_OK);
		mkdirSync(scratch, { recursive: true });
		writeFileSync(probe, '');
		rmSync(probe, { force: true });
	} catch (error) {
		checks.push(makeCheck('write', false));
		return ckError(
			'TREE-READONLY',
			`cannot write into ${scratch}: ${error instanceof Error ? error.message : String(error)}`,
			`give the current user write access to ${tree} (codkit writes its scratch state under ${scratch})`
		);
	}
	checks.push(makeCheck('write', true, `${scratch} is writable`));
	return null;
}

function checkClean(topLevel: string, roots: readonly OwnedRoot[], delivered: readonly string[], checks: TreeCheck[]): TreeIdentityResult {
	// Every untracked file by name: a delivery is judged file by file, and a
	// directory git would fold into one entry could hide a stray file in it.
	const status = runGit({ args: ['status', '--porcelain', '--untracked-files=all'], cwd: topLevel });
	if (status.status !== 0) {
		checks.push(makeCheck('clean', false));
		return {
			checks,
			fatal: ckError(
				'NOT-A-REPO',
				`git status failed in ${topLevel}: ${firstLine(status.stderr)}`,
				'check that the fork tree is a healthy git work tree'
			)
		};
	}
	// Own code lives in the tree but is owned by patchset: it is expected to differ
	// from the upstream pin and is never "dirt" (PROP-008 ##ID-CHECK-CLEAN).
	// Every directory the delta owns is expected to differ from the pin, not only
	// the own root (PROP-016 ##TYPE-AREA-LAYOUT).
	// An exact delivery of an own extension or an input is untracked by
	// construction and a runtime copy of the delta: only its untracked entry
	// is exempt, an edited or stray path in the same directory remains dirt.
	const ownPrefixes = ownedTreePrefixes(roots);
	const named = ownPrefixes.join(', ');
	const exact = new Set(delivered);
	const dirtyFiles = parsePorcelain(status.stdout)
		.filter((entry) => !ownPrefixes.some((prefix) => entry.path.startsWith(prefix)))
		.filter((entry) => entry.status !== '??' || !exact.has(entry.path))
		.map((entry) => entry.path);
	const ok = dirtyFiles.length === 0;
	checks.push(makeCheck('clean', ok, ok ? `no changes outside ${named}` : `${dirtyFiles.length} path(s) changed outside ${named}`));
	return { checks, fatal: null, dirtyFiles };
}

/**
 * The entries of `git status --porcelain` v1, status and path. For a rename the target path is the
 * one that matters here; `core.quotepath=false` (forced by gitx) keeps non-ASCII
 * paths unquoted, so only genuinely exotic names arrive quoted.
 */
function parsePorcelain(stdout: string): readonly { readonly status: string; readonly path: string }[] {
	const entries: { readonly status: string; readonly path: string }[] = [];
	for (const line of stdout.split('\n')) {
		if (line.length < 4) {
			continue;
		}
		const rest = line.slice(3);
		const arrow = rest.indexOf(' -> ');
		entries.push({ status: line.slice(0, 2), path: unquote(arrow === -1 ? rest : rest.slice(arrow + 4)) });
	}
	return entries;
}

function unquote(path: string): string {
	return path.length >= 2 && path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path;
}

function makeCheck(id: TreeCheckId, ok: boolean, info?: string): TreeCheck {
	// exactOptionalPropertyTypes: the key is absent, never an explicit undefined.
	return info === undefined ? { id, name: CHECK_NAMES[id], ok } : { id, name: CHECK_NAMES[id], ok, info };
}

function shortSha(sha: string): string {
	return sha.slice(0, 8);
}

function firstLine(text: string): string {
	const trimmed = text.trim();
	if (trimmed === '') {
		return 'no output';
	}
	const [line] = trimmed.split('\n');
	return line ?? 'no output';
}
