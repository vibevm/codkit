/** @scope spec://codkit/modules/codkit/PROP-007#CMD-BUNDLES-REMOVE */
// codkit bundles remove <name>... (PROP-007 ##CMD-BUNDLES-REMOVE): take a bundle
// out of the patch set - what `codkit bundles add` put in: its declaration in
// codkit.json (the `bundles` key itself once the list is empty), its overlay
// record and the guard test of the record. Every named bundle is checked before
// anything is written, and nothing here touches a fork tree: the next `load`
// withdraws the unit from the cache by the stamp (PROP-008 ##BUNDLES-LOAD).

import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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
import type { CommandContext, CommandDefinition } from '../lib/command.ts';
import { EXIT_OK, patchesRoot, requireProjectType } from '../lib/command.ts';
import { CONFIG_FILE_NAME, LOCAL_CONFIG_FILE_NAME, loadLocalConfig } from '../lib/configFile.ts';
import { removeContainedFile } from '../lib/containedFile.ts';
import { declaredTestIds } from '../lib/inventory.ts';
import type { JsonValue } from '../lib/jsonOut.ts';
import { loadOverlays } from '../lib/layers/overlay.ts';
import type { Overlay } from '../lib/layers/overlay.ts';
import { withLock } from '../lib/lock.ts';
import { ckError } from '../lib/messages.ts';

const USAGE_REMOVE = 'usage: codkit bundles remove <name>...';

/** One artifact `remove` takes out: its path, and whether it is there. */
type Removal = { readonly path: string; readonly present: boolean };

/** What `remove` takes out of the patch set for one bundle. */
type RemovalPlan = {
	readonly name: string;
	/** The id of the record, or null when the patch set holds no record of the unit. */
	readonly id: string | null;
	readonly record: Removal;
	readonly guard: Removal;
	/** The contract tests the record names besides its own guard: their tests are not the bundle's to remove. */
	readonly otherTests: readonly string[];
	/** The cache of the tree the next `load` withdraws the unit from. */
	readonly cachePath: string;
};

async function runRemove(ctx: CommandContext): Promise<number> {
	try {
		return removeBundles(ctx);
	} catch (error) {
		return answerBundles(ctx, error);
	}
}

function removeBundles(ctx: CommandContext): number {
	const config = requireBundlesConfig(ctx.config, 'remove');
	const type = requireProjectType(ctx);
	const layer = bundleLayer(type, 'bundles remove');
	const patchesDir = patchesRoot(ctx);
	if (ctx.args.length === 0 || ctx.args.some((given) => given === '')) {
		throw ckError('CONFIG', 'bundles remove needs the names of the bundles to take out', USAGE_REMOVE);
	}
	const names = [...new Set(ctx.args)];
	const declared = config.bundles ?? [];
	for (const name of names) declaredBundleNamed(declared, name);
	const overlays = loadOverlays(patchesDir, type);
	// Every named bundle is checked before anything is written.
	const planned = names.map((name) => removalOf(type, layer, patchesDir, config.typeConfig.ownRoot, overlays, name));
	const local = loadLocalConfig(patchesDir)?.bundles ?? [];

	// codkit.json first, under the lock every writer of it takes; the artifacts
	// after it, so that a refusal of the declaration leaves every one in place.
	withLock(patchesDir, CONFIG_LOCK_ID, 'bundles remove', () => dropDeclarations(patchesDir, names));
	for (const plan of planned) {
		ctx.out.info(`bundle ${plan.name}: removed from ${CONFIG_FILE_NAME}`);
		for (const [artifact, what] of [
			[plan.record, 'overlay record'],
			[plan.guard, 'guard test']
		] as const) {
			if (artifact.present) {
				removeContainedFile(patchesDir, artifact.path, { what: artifact.path });
				ctx.out.info(`removed ${artifact.path}`);
			} else {
				ctx.out.info(`bundle ${plan.name}: no ${what} at ${artifact.path}`);
			}
		}
		if (plan.otherTests.length > 0) {
			ctx.out.warn(
				`the record ${plan.id ?? ''} named the contract test(s) ${plan.otherTests.join(', ')} besides its guard; their tests stay under the own root`
			);
		}
		if (local.some((entry) => entry.name === plan.name)) {
			ctx.out.warn(
				`${LOCAL_CONFIG_FILE_NAME} names bundle ${plan.name}, which ${CONFIG_FILE_NAME} declares no more; take that entry out on this machine`
			);
		}
		ctx.out.info(`next: codkit load withdraws ${plan.cachePath} from the fork tree`);
	}
	ctx.out.info('commit the removal');
	ctx.out.setData({
		bundles: planned.map((plan) => ({
			name: plan.name,
			cachePath: plan.cachePath,
			artifacts: [CONFIG_FILE_NAME, ...[plan.record, plan.guard].filter((artifact) => artifact.present).map((artifact) => artifact.path)]
		}))
	} satisfies JsonValue);
	return EXIT_OK;
}

/**
 * What `remove` takes out for one bundle: the record at the path `add` writes
 * it - whole, with every operation the product wrote into it for the unit -
 * and the guard at the path the type's generator gives it. A record that
 * appends the unit from another overlay is refused: one operation is never
 * taken out of an overlay this command did not write. A file at the path of
 * the guard that declares no suite of the record's id is not its guard, and it
 * stays.
 */
function removalOf(
	type: ProjectType,
	layer: BundleLayer,
	patchesDir: string,
	ownRoot: string,
	overlays: readonly Overlay[],
	name: string
): RemovalPlan {
	const conventional = recordArtifactPath(layer, name);
	const found = recordOf(overlays, layer, name);
	if (found !== null && found.overlay.artifactPath !== conventional) {
		throw ckError(
			'CONFIG',
			`bundle ${name}: ${found.overlay.artifactPath} appends it to ${layer.manifestTarget}, and bundles remove takes out only the record bundles add writes, ${conventional}`,
			`take the append of ${name} out of ${found.overlay.artifactPath} by hand, with its guard test, then run codkit bundles remove ${name} again`,
			found.overlay.artifactPath
		);
	}
	const record = overlays.find((overlay) => overlay.artifactPath === conventional) ?? null;
	const entry = found === null ? null : previousEntry(layer, found.operation.value);
	const guardPath = guardGenerator(type)({
		id: record?.id ?? '',
		unit: {
			name,
			version: entry?.version ?? '',
			sha256: entry?.sha256 ?? '',
			...(entry?.targets === undefined ? {} : { targets: entry.targets })
		},
		ownRoot,
		manifestTarget: layer.manifestTarget
	}).path;
	const guardPresent = regularFileAt(patchesDir, guardPath);
	if (
		guardPresent &&
		record !== null &&
		!declaredTestIds(readFileSync(join(patchesDir, ...guardPath.split('/')), 'utf8')).includes(record.id)
	) {
		throw ckError(
			'ARTIFACT-BROKEN',
			`${guardPath} declares no suite ${record.id}: it is not the guard of the record of ${name}`,
			`it stays; take it out by hand if it belongs to the bundle, then run codkit bundles remove ${name} again`,
			guardPath
		);
	}
	return {
		name,
		id: record?.id ?? null,
		record: { path: conventional, present: regularFileAt(patchesDir, conventional) },
		guard: { path: guardPath, present: guardPresent },
		otherTests: record === null ? [] : record.contractTests.filter((test) => test !== record.id),
		cachePath: layer.cachePath(name)
	};
}

/** Whether a regular file is at a path of the patch set; anything else there is refused before a write. */
function regularFileAt(patchesDir: string, path: string): boolean {
	let stat;
	try {
		stat = lstatSync(join(patchesDir, ...path.split('/')));
	} catch {
		return false;
	}
	if (!stat.isFile()) {
		throw ckError('ARTIFACT-BROKEN', `${path} is not a regular file`, 'inspect it and take it out by hand', path);
	}
	return true;
}

/** Take the declarations of the named bundles out of codkit.json; a name gone in the meantime is refused. */
function dropDeclarations(patchesDir: string, names: readonly string[]): void {
	rewriteDeclarations(patchesDir, (declared) => {
		for (const name of names) declaredBundleNamed(declared, name);
		return declared.filter((entry) => !names.includes(entry.name));
	});
}

export const bundlesRemoveCommand: CommandDefinition = {
	name: 'bundles remove',
	summary: 'take bundles out of the patch set: their declaration, overlay record and guard test',
	configMode: 'load',
	roots: 'patches',
	maxArgs: 100,
	run: runRemove
};
