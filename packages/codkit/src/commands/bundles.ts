/** @scope spec://codkit/modules/codkit/PROP-007#CMD-BUNDLES-ADD */
// codkit bundles add <archive>... --id <id> [--owner <owner>] [--reason <text>]
// and codkit bundles update [<name>...|--all] (PROP-007 ##CMD-BUNDLES-ADD,
// ##CMD-BUNDLES-UPDATE): the declaration of a bundle - a unit the product ships
// inside its distribution, built elsewhere and delivered as an archive the
// upstream build already takes (PROP-003 ##CFG-BUNDLES).
//
// `add` reads the identity of the unit from the manifest inside the archive the
// way the type's bundles layer names it - and the target an archive was built
// for, when the unit is built per target, one archive each - hashes the
// archives, appends the
// declaration to codkit.json canonically under the configuration lock, and
// writes the overlay record with one `append` on the manifest's list (PROP-005
// ##OVERLAY-APPEND) and the guard test the layer makes mandatory, through the
// type's generator. `update` reads the archives again and rewrites the version
// and the hash in the record and in the guard; `bundles remove` takes out what
// `add` put in (bundlesRemove.ts). Every refusal comes before the first write,
// and nothing here touches a fork tree: the bytes of a bundle reach the tree
// through `load` and `package` (PROP-008 ##BUNDLES-LOAD).

import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BundleLayer, ProjectType } from '@codkit/type-api';
import {
	CONFIG_LOCK_ID,
	answerBundles,
	bundleLayer,
	declaredBundleNamed,
	guardGenerator,
	previousEntry,
	recordArtifactPath,
	recordOf,
	requireBundlesConfig,
	rewriteDeclarations
} from '../lib/bundleRecords.ts';
import { declaredBundleFile, resolveBundleFile } from '../lib/bundlesDeclaration.ts';
import type { BundleConfig } from '../lib/bundlesDeclaration.ts';
import type { CommandContext, CommandDefinition } from '../lib/command.ts';
import { EXIT_ENVIRONMENT, EXIT_OK, commandFlagGiven, commandFlagValue, patchesRoot, requireProjectType } from '../lib/command.ts';
import { CONFIG_FILE_NAME } from '../lib/configFile.ts';
import type { CodkitConfig } from '../lib/configFile.ts';
import { loadConventions } from '../lib/conventionsFile.ts';
import { refuseExisting, unitReminder, writeGenerated } from '../lib/genFeature.ts';
import { productHeader } from '../lib/genTemplates.ts';
import { profileHeaderOf } from './gen.ts';
import type { GeneratedFile } from '../lib/genFeature.ts';
import type { JsonValue } from '../lib/jsonOut.ts';
import { OVERLAY_SCHEMA_VERSION, loadOverlays, parseOverlay, serializeOverlay } from '../lib/layers/overlay.ts';
import type { JsonLike, OverlayDocument, OverlayOperation } from '../lib/layers/overlay.ts';
import { withLock } from '../lib/lock.ts';
import { ckError } from '../lib/messages.ts';
import { OWNERS_PATH, loadOwnerKeys } from '../lib/owners.ts';
import { pinKey } from '../lib/pinIdentity.ts';
import { hashFile, readZipEntry } from '../lib/zipArchive.ts';

const ID = '--id';
const OWNER = '--owner';
const REASON = '--reason';
const ALL = '--all';
/** The intervention type and category of a bundle record: the product extends a list of the manifest with its own unit. */
const RECORD_TYPE = 'extend';
const RECORD_CATEGORY = 'own';
const USAGE_ADD = `usage: codkit bundles add <archive>... ${ID} CK-<subsystem>-<NNN> [${OWNER} <owner>] [${REASON} <text>]`;
const USAGE_UPDATE = 'usage: codkit bundles update <name>...|--all';
const NO_HEADER_WARNING = 'the guard test carries no licence header: no licensing profile is selected (codkit.licensing.json)';

/** What one archive holds, as the layer reads it. */
type ReadArchive = {
	readonly path: string;
	readonly asGiven: string;
	readonly name: string;
	readonly version: string;
	readonly sha256: string;
	/** The target the archive was built for, or null when it serves every platform. */
	readonly target: string | null;
};

/** A unit as one or several archives make it: one archive for every platform, or one per target. */
type ReadUnit = {
	readonly name: string;
	readonly version: string;
	readonly archives: readonly ReadArchive[];
	/** The hash of the one archive; empty for a unit built per target. */
	readonly sha256: string;
	/** The hash of each target's archive, for a unit built per target. */
	readonly targets: Readonly<Record<string, string>> | undefined;
};

/** main.ts answers a bare namespace before this runs. */
async function runNamespace(): Promise<number> {
	return EXIT_ENVIRONMENT;
}

async function runAdd(ctx: CommandContext): Promise<number> {
	try {
		return addBundle(ctx);
	} catch (error) {
		return answerBundles(ctx, error);
	}
}

async function runUpdate(ctx: CommandContext): Promise<number> {
	try {
		return updateBundles(ctx);
	} catch (error) {
		return answerBundles(ctx, error);
	}
}

function addBundle(ctx: CommandContext): number {
	const config = requireBundlesConfig(ctx.config, 'add');
	const type = requireProjectType(ctx);
	const layer = bundleLayer(type, 'bundles add');
	const patchesDir = patchesRoot(ctx);
	if (ctx.args.length === 0 || ctx.args.some((given) => given === '')) {
		throw ckError('CONFIG', 'bundles add needs the archive of the unit, or the archive of each of its targets', USAGE_ADD);
	}
	const id = commandFlagValue(ctx.commandFlags, ID);
	if (id === null || id === '') throw ckError('CONFIG', `bundles add needs ${ID}`, USAGE_ADD);

	const archive = unitOf(
		layer,
		ctx.args.map((given) => readArchive(layer, resolve(given), given))
	);
	if ((config.bundles ?? []).some((bundle) => bundle.name === archive.name)) {
		throw ckError(
			'CONFIG',
			`codkit.json already declares the bundle ${archive.name}`,
			`codkit bundles update ${archive.name} rewrites its record from the archive; to move the archive, edit its file in codkit.json`
		);
	}
	const conventions = loadConventions(type, patchesDir);
	if (!new RegExp(conventions.idPattern).test(id)) {
		throw ckError(
			'MARKER-BAD-ID',
			`id "${id}" does not match the id pattern of conventions.json`,
			`use an id of the form CK-<subsystem>-<NNN> with a subsystem from conventions.json (pattern: ${conventions.idPattern})`
		);
	}
	if (!conventions.interventionTypes.includes(RECORD_TYPE) || !conventions.categories.includes(RECORD_CATEGORY)) {
		throw ckError(
			'CONFIG',
			`a bundle record is an intervention of type ${RECORD_TYPE} and category ${RECORD_CATEGORY}, and conventions.json does not know them`,
			'add them to the vocabularies of conventions.json, or write the record by hand with codkit overlay new'
		);
	}
	const overlays = loadOverlays(patchesDir, type);
	const taken = overlays.find((overlay) => overlay.id === id);
	if (taken !== undefined) {
		throw ckError(
			'MARKER-DUP-ID',
			`id already used: ${id} is the id of ${taken.artifactPath}`,
			'give this bundle its own id',
			taken.artifactPath
		);
	}
	const owner = ownerOf(patchesDir, commandFlagValue(ctx.commandFlags, OWNER));
	const reason = commandFlagValue(ctx.commandFlags, REASON) ?? `the product ships ${archive.name} inside its distribution`;
	const declared: BundleConfig =
		archive.targets === undefined
			? { name: archive.name, file: declaredBundleFile(patchesDir, archive.archives[0]?.path ?? '', archive.archives[0]?.asGiven ?? '') }
			: {
					name: archive.name,
					files: Object.fromEntries(
						archive.archives.map((read) => [read.target ?? '', declaredBundleFile(patchesDir, read.path, read.asGiven)])
					)
				};

	const artifact = recordArtifactPath(layer, archive.name);
	const document: OverlayDocument = {
		codkitOverlay: OVERLAY_SCHEMA_VERSION,
		id,
		target: layer.manifestTarget,
		type: RECORD_TYPE,
		category: RECORD_CATEGORY,
		owner,
		reason,
		link: 'none',
		cause: 'none',
		pin: `${pinKey(config.pin)}@${config.pin.sha}`,
		contractTests: [id],
		operations: [recordOperation(layer, archive)]
	};
	const record: GeneratedFile = { path: artifact, text: serializeOverlay(document) };
	// The bytes this command writes are the bytes the loader accepts.
	parseOverlay(JSON.parse(record.text), artifact);
	const guard = guardOf(type, patchesDir, { id, archive, ownRoot: config.typeConfig.ownRoot, manifestTarget: layer.manifestTarget });
	refuseExisting(patchesDir, [record, guard]);

	// codkit.json first, under the lock every writer of it takes; the two
	// artifacts after it, so that a refusal of the declaration leaves nothing.
	withLock(patchesDir, CONFIG_LOCK_ID, 'bundles add', () => appendDeclaration(patchesDir, declared));
	writeGenerated(patchesDir, [record, guard]);

	for (const read of archive.archives) {
		const file = read.target === null ? declared.file : declared.files?.[read.target];
		ctx.out.info(
			`bundle ${archive.name}@${archive.version}${read.target === null ? '' : ` for ${read.target}`}: ${file ?? read.asGiven} (sha256 ${read.sha256.slice(0, 12)})`
		);
	}
	ctx.out.info(`${CONFIG_FILE_NAME}: bundles += ${archive.name}`);
	ctx.out.info(`created ${record.path}`);
	ctx.out.info(`created ${guard.path}`);
	if (!guard.headerWritten) ctx.out.warn(NO_HEADER_WARNING);
	ctx.out.info(`next: ${unitReminder(guard.path.slice(0, guard.path.lastIndexOf('/')))}`);
	ctx.out.info("commit them together with the archive's new content");
	ctx.out.setData({
		name: archive.name,
		version: archive.version,
		sha256: archive.sha256,
		...(declared.file === undefined ? {} : { file: declared.file }),
		...(declared.files === undefined ? {} : { files: { ...declared.files } }),
		...(archive.targets === undefined ? {} : { targets: { ...archive.targets } }),
		artifacts: [CONFIG_FILE_NAME, record.path, guard.path],
		headerWritten: guard.headerWritten
	} satisfies JsonValue);
	return EXIT_OK;
}

function updateBundles(ctx: CommandContext): number {
	const config = requireBundlesConfig(ctx.config, 'update');
	const type = requireProjectType(ctx);
	const layer = bundleLayer(type, 'bundles update');
	const patchesDir = patchesRoot(ctx);
	const selected = selectedBundles(ctx, config);
	const overlays = loadOverlays(patchesDir, type);

	// Every named bundle is read and checked before one is written.
	const planned = selected.map((bundle) => {
		const found = recordOf(overlays, layer, bundle.name);
		if (found === null) {
			throw ckError(
				'CONFIG',
				`bundle ${bundle.name}: no overlay record appends it to ${layer.manifestTarget}`,
				`codkit bundles add <archive> --id <id> writes the record; expected ${recordArtifactPath(layer, bundle.name)}`
			);
		}
		const archive = declaredUnitOf(layer, patchesDir, bundle);
		if (archive.name !== bundle.name) {
			throw ckError(
				'CONFIG',
				`bundle ${bundle.name}: the archives codkit.json names hold ${archive.name}@${archive.version}`,
				'point codkit.json at the archives of this unit, or declare the other one with codkit bundles add'
			);
		}
		const previous = previousEntry(layer, found.operation.value);
		const from = { version: previous?.version ?? '', sha256: previous?.sha256 ?? '', targets: previous?.targets };
		const changed = from.version !== archive.version || from.sha256 !== archive.sha256 || !sameTargets(from.targets, archive.targets);
		const guard = guardOf(type, patchesDir, {
			id: found.overlay.id,
			archive,
			ownRoot: config.typeConfig.ownRoot,
			manifestTarget: layer.manifestTarget
		});
		const { artifactPath, ...document } = found.overlay;
		const operations = document.operations.map((operation) =>
			operation === found.operation ? recordOperation(layer, archive) : operation
		);
		const record: GeneratedFile = { path: artifactPath, text: serializeOverlay({ ...document, operations }) };
		parseOverlay(JSON.parse(record.text), artifactPath);
		return { bundle, archive, from, changed, record, guard };
	});

	for (const plan of planned) {
		if (plan.changed) writeGenerated(patchesDir, [plan.record, plan.guard]);
		ctx.out.info(
			plan.changed
				? `bundle ${plan.bundle.name}: ${plan.from.version} (${hashesOf(plan.from)}) -> ${plan.archive.version} (${hashesOf(plan.archive)})`
				: `bundle ${plan.bundle.name}: already current`
		);
	}
	if (planned.some((plan) => plan.changed)) ctx.out.info("commit the rewritten record and guard together with the archive's new content");
	if (planned.some((plan) => plan.changed && !plan.guard.headerWritten)) ctx.out.warn(NO_HEADER_WARNING);
	ctx.out.setData({
		bundles: planned.map((plan) => ({
			name: plan.bundle.name,
			from: {
				version: plan.from.version,
				sha256: plan.from.sha256,
				...(plan.from.targets === undefined ? {} : { targets: { ...plan.from.targets } })
			},
			to: {
				version: plan.archive.version,
				sha256: plan.archive.sha256,
				...(plan.archive.targets === undefined ? {} : { targets: { ...plan.archive.targets } })
			},
			changed: plan.changed,
			headerWritten: plan.guard.headerWritten,
			artifacts: plan.changed ? [plan.record.path, plan.guard.path] : []
		}))
	} satisfies JsonValue);
	return EXIT_OK;
}

/** The bundles the arguments name, or every one with `--all`; a name codkit.json does not declare is refused. */
function selectedBundles(ctx: CommandContext, config: CodkitConfig): readonly BundleConfig[] {
	const declared = config.bundles ?? [];
	const all = commandFlagGiven(ctx.commandFlags, ALL);
	if (all === ctx.args.length > 0) {
		throw ckError('CONFIG', 'bundles update needs the names of bundles, or --all', USAGE_UPDATE);
	}
	if (all) {
		if (declared.length === 0) throw ckError('CONFIG', 'codkit.json declares no bundles', 'declare one with codkit bundles add <archive>');
		return declared;
	}
	return ctx.args.map((name) => declaredBundleNamed(declared, name));
}

/** The archive read the way the layer says: its hash, and the identity of the unit from the manifest inside it. */
function readArchive(layer: BundleLayer, path: string, asGiven: string): ReadArchive {
	if (!existsSync(path) || !statSync(path).isFile()) {
		throw ckError(
			'CONFIG',
			`the ${layer.archiveWord} ${asGiven} is not there`,
			`give the path of the ${layer.archiveWord}, absolute or relative to the current directory`
		);
	}
	let manifest: Uint8Array | null;
	try {
		manifest = readZipEntry(path, layer.archiveManifest);
	} catch (error) {
		throw ckError(
			'CONFIG',
			`${asGiven} is not a zip archive: ${error instanceof Error ? error.message : String(error)}`,
			`a ${layer.archiveWord} is a zip with ${layer.archiveManifest} inside`
		);
	}
	if (manifest === null) {
		throw ckError(
			'CONFIG',
			`${asGiven} holds no ${layer.archiveManifest}`,
			`a ${layer.archiveWord} carries the manifest of its unit at ${layer.archiveManifest}`
		);
	}
	const identity = layer.identity(Buffer.from(manifest).toString('utf8'));
	if (identity === null) {
		throw ckError(
			'CONFIG',
			`${layer.archiveManifest} of ${asGiven} declares no name or no version`,
			'the manifest inside the archive must name the unit and its version'
		);
	}
	if (!layer.namePattern.test(identity.name)) {
		throw ckError(
			'CONFIG',
			`${asGiven} names its unit ${JSON.stringify(identity.name)}, which is not a name of the ${layer.archiveWord} kind`,
			`the name must match ${layer.namePattern.source}`
		);
	}
	return {
		path,
		asGiven,
		name: identity.name,
		version: identity.version,
		sha256: hashFile(path).sha256,
		target: archiveTargetOf(layer, path, asGiven)
	};
}

/** The target an archive was built for, as its own manifest names it; null when it serves every platform. */
function archiveTargetOf(layer: BundleLayer, path: string, asGiven: string): string | null {
	if (layer.archiveTargetManifest === null) return null;
	const manifest = readZipEntry(path, layer.archiveTargetManifest);
	if (manifest === null) return null;
	const target = layer.archiveTarget(Buffer.from(manifest).toString('utf8'));
	if (target !== null && layer.targets.length > 0 && !layer.targets.includes(target)) {
		throw ckError(
			'CONFIG',
			`${asGiven} was built for ${target}, which is not a target of the ${layer.archiveWord} kind`,
			`the targets: ${layer.targets.join(', ')}`
		);
	}
	return target;
}

/**
 * One unit from its archives: one archive that serves every platform, or one
 * archive per target - of one name and one version, each target once.
 */
function unitOf(layer: BundleLayer, archives: readonly ReadArchive[]): ReadUnit {
	const first = archives[0];
	if (first === undefined) throw ckError('CONFIG', 'bundles add needs the archive of the unit', USAGE_ADD);
	for (const read of archives) {
		if (read.name !== first.name || read.version !== first.version) {
			throw ckError(
				'CONFIG',
				`${read.asGiven} holds ${read.name}@${read.version}, and ${first.asGiven} holds ${first.name}@${first.version}`,
				'the archives of one bundle are the targets of one unit at one version'
			);
		}
	}
	const perTarget = archives.some((read) => read.target !== null);
	if (!perTarget) {
		if (archives.length > 1) {
			throw ckError(
				'CONFIG',
				`${archives.length} archives of ${first.name} name no target`,
				`give the one ${layer.archiveWord} that serves every platform, or the ${layer.archiveWord} of each target`
			);
		}
		return { name: first.name, version: first.version, archives, sha256: first.sha256, targets: undefined };
	}
	const targets: Record<string, string> = {};
	for (const read of archives) {
		if (read.target === null) {
			throw ckError(
				'CONFIG',
				`${read.asGiven} names no target, and the other archives of ${first.name} do`,
				`give the ${layer.archiveWord} of each target`
			);
		}
		if (targets[read.target] !== undefined) {
			throw ckError('CONFIG', `two archives of ${first.name} are built for ${read.target}`, 'give each target once');
		}
		targets[read.target] = read.sha256;
	}
	return { name: first.name, version: first.version, archives, sha256: '', targets };
}

/** The unit as the archives codkit.json declares make it; every declared archive must be there. */
function declaredUnitOf(layer: BundleLayer, patchesDir: string, bundle: BundleConfig): ReadUnit {
	if (bundle.files === undefined) {
		const file = bundle.file ?? '';
		const read = readArchive(layer, resolveBundleFile(patchesDir, file), file);
		if (read.target !== null) {
			throw ckError(
				'CONFIG',
				`${file} was built for ${read.target}, and codkit.json declares one archive of ${bundle.name} for every platform`,
				`declare "files" with the archive of each target`
			);
		}
		return unitOf(layer, [read]);
	}
	const reads = Object.entries(bundle.files).map(([target, file]) => {
		const read = readArchive(layer, resolveBundleFile(patchesDir, file), file);
		if (read.target !== target) {
			throw ckError(
				'CONFIG',
				`${file} is declared as the archive of ${target} of ${bundle.name}, and it was built for ${read.target ?? 'every platform'}`,
				'point each target of the files of the bundle at the archive built for it'
			);
		}
		return read;
	});
	return unitOf(layer, reads);
}

function sameTargets(left: Readonly<Record<string, string>> | undefined, right: Readonly<Record<string, string>> | undefined): boolean {
	const a = Object.entries(left ?? {}).sort(([x], [y]) => x.localeCompare(y));
	const b = Object.entries(right ?? {}).sort(([x], [y]) => x.localeCompare(y));
	return JSON.stringify(a) === JSON.stringify(b);
}

/** The hashes of a unit as a report prints them: the one hash, or each target's. */
function hashesOf(unit: { readonly sha256: string; readonly targets?: Readonly<Record<string, string>> | undefined }): string {
	if (unit.targets === undefined) return unit.sha256.slice(0, 12);
	return Object.entries(unit.targets)
		.map(([target, sha256]) => `${target} ${sha256.slice(0, 12)}`)
		.join(', ');
}

/**
 * The owner is the one `--owner` names - which must be declared when
 * owners.json exists - or the only one of owners.json. A patch set with several
 * owners and no flag has nobody to answer for the bundle, and the run says so.
 */
function ownerOf(patchesDir: string, given: string | null): string {
	const owners = loadOwnerKeys(patchesDir);
	if (given !== null && given !== '') {
		if (owners !== null && !owners.includes(given)) {
			throw ckError(
				'OWNER-UNKNOWN',
				`owner "${given}" is not declared in ${OWNERS_PATH}`,
				`use one of: ${owners.join(', ')}   (or add the owner to ${OWNERS_PATH} first)`,
				OWNERS_PATH
			);
		}
		return given;
	}
	const only = owners?.length === 1 ? owners[0] : undefined;
	if (only !== undefined) return only;
	throw ckError(
		'CONFIG',
		owners === null
			? `bundles add needs ${OWNER} <name>: the patch set has no ${OWNERS_PATH} to take the owner from`
			: `bundles add needs ${OWNER} <name>: ${OWNERS_PATH} declares ${owners.length} owner(s)`,
		owners === null || owners.length === 0 ? `name the owner of the bundle record with ${OWNER}` : `use one of: ${owners.join(', ')}`
	);
}

/** The one operation of a record: the layer's entry for the unit, appended to the list of the manifest. */
function recordOperation(layer: BundleLayer, archive: ReadUnit): OverlayOperation {
	const value = JSON.parse(
		JSON.stringify(
			layer.entry({
				name: archive.name,
				version: archive.version,
				sha256: archive.sha256,
				...(archive.targets === undefined ? {} : { targets: archive.targets })
			})
		)
	) as JsonLike;
	return { op: 'append', path: [...layer.listPath], value };
}

/** The guard test the type generates for the record (PROP-007 ##CMD-BUNDLES-ADD), headed the way the product heads its files. */
function guardOf(
	type: ProjectType,
	patchesDir: string,
	request: { readonly id: string; readonly archive: ReadUnit; readonly ownRoot: string; readonly manifestTarget: string }
): GeneratedFile & { readonly headerWritten: boolean } {
	const module = guardGenerator(type)({
		id: request.id,
		unit: {
			name: request.archive.name,
			version: request.archive.version,
			sha256: request.archive.sha256,
			...(request.archive.targets === undefined ? {} : { targets: request.archive.targets })
		},
		ownRoot: request.ownRoot,
		manifestTarget: request.manifestTarget
	});
	// ##HEADER-FROM-PROFILE: the guard is product code, so it carries the
	// product's header when a licensing profile is selected, the way gen feature
	// heads its files; update rewrites the file whole, header included.
	const header = profileHeaderOf(patchesDir, type);
	const text = header === null ? module.text : `${productHeader(header.headerFor(module.path))}\n${module.text}`;
	return { path: module.path, text, headerWritten: header !== null };
}

/** Append the declaration to codkit.json. */
function appendDeclaration(patchesDir: string, bundle: BundleConfig): void {
	rewriteDeclarations(patchesDir, (declared) => {
		if (declared.some((entry) => entry.name === bundle.name)) {
			throw ckError(
				'CONFIG',
				`codkit.json already declares the bundle ${bundle.name}`,
				`codkit bundles update ${bundle.name} rewrites its record`
			);
		}
		return [...declared, bundle];
	});
}

export const bundlesCommand: CommandDefinition = {
	name: 'bundles',
	summary: 'namespace of the bundles the product ships; run bundles add, bundles update or bundles remove',
	configMode: 'none',
	namespace: true,
	roots: 'none',
	maxArgs: 0,
	run: runNamespace
};

export const bundlesAddCommand: CommandDefinition = {
	name: 'bundles add',
	summary: 'declare a bundle from its archive: codkit.json, the overlay record and its guard test',
	configMode: 'load',
	roots: 'patches',
	maxArgs: 20,
	commandFlags: [ID, OWNER, REASON],
	run: runAdd
};

export const bundlesUpdateCommand: CommandDefinition = {
	name: 'bundles update',
	summary: 'rewrite the version and the hash of bundles from their archives',
	configMode: 'load',
	roots: 'patches',
	maxArgs: 100,
	commandFlags: [ALL],
	run: runUpdate
};
