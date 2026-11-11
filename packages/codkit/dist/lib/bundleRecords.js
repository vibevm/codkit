/** @scope spec://codkit/modules/codkit/PROP-007#CMD-BUNDLES-ADD */
// What the bundles commands share (PROP-007 ##CMD-BUNDLES-ADD,
// ##CMD-BUNDLES-UPDATE, ##CMD-BUNDLES-REMOVE): the exit code of a refusal, the
// layer a command declares against, the overlay record of a bundle and the
// generator of its guard, and the canonical rewrite of the `bundles` list of
// codkit.json under the lock every writer of the file takes.
import { requireCapability } from '../types/capability.js';
import { bytesEqual, encodeUtf8 } from './bytes.js';
import { declarationOf } from './bundlesDeclaration.js';
import { EXIT_CHECK_FAILED, EXIT_ENVIRONMENT } from './command.js';
import { CONFIG_FILE_NAME, parseBaseConfig, parseConfigBytes, serializeBaseConfig } from './configFile.js';
import { readContainedFile, writeContainedFileAtomic } from './containedFile.js';
import { OVERLAY_FILE_SUFFIX, OVERLAYS_DIR, overlayArtifactName } from './layers/overlay.js';
import { ckError, isCkError } from './messages.js';
/** The lock every writer of codkit.json takes (the pin update of a cycle included). */
export const CONFIG_LOCK_ID = 'cycle-global';
/**
 * PROP-007 ##CLI-EXIT-CODES, as `overlay new` reads it: a problem with what was
 * typed, with the archive or with the configuration is a startup failure (2); a
 * problem with the state of the delta - a taken id, an unknown owner, an
 * artifact that is already there or is not what it should be - is a check that
 * did not pass (1).
 */
export function answerBundles(ctx, error) {
    if (!isCkError(error))
        throw error;
    ctx.out.addError(error.toPayload());
    return error.code === 'CONFIG' || error.code === 'TYPE-CAPABILITY' ? EXIT_ENVIRONMENT : EXIT_CHECK_FAILED;
}
export function requireBundlesConfig(config, verb) {
    if (config === null) {
        throw ckError('CONFIG', `codkit.json was not found in the patchset root: bundles ${verb} declares against it`, 'run from a patchset checkout that carries codkit.json');
    }
    return config;
}
/** The layer, after the capability: a type without it has nothing to declare a bundle against. */
export function bundleLayer(type, what) {
    requireCapability(type, 'bundles', what);
    const layer = type.layers.bundles;
    if (layer === null) {
        throw ckError('TYPE-CAPABILITY', `${what}: the project type ${type.id} declares the capability bundles but answers no bundles layer`, 'report this to the author of the type');
    }
    return layer;
}
/** The declared bundle of a name; a name codkit.json does not declare is refused. */
export function declaredBundleNamed(declared, name) {
    const bundle = declared.find((candidate) => candidate.name === name);
    if (bundle === undefined) {
        throw ckError('CONFIG', `codkit.json declares no bundle named ${name}`, `the declared bundles: ${declared.map((entry) => entry.name).join(', ') || 'none'}`);
    }
    return bundle;
}
/** `delta/overlays/<target as a patch name>.bundle-<name>.overlay.json`. */
export function recordArtifactPath(layer, name) {
    const conventional = overlayArtifactName(layer.manifestTarget);
    return `${OVERLAYS_DIR}/${conventional.slice(0, -OVERLAY_FILE_SUFFIX.length)}.bundle-${name}${OVERLAY_FILE_SUFFIX}`;
}
/** The record of a bundle: the overlay at the conventional path, or any overlay of the target that appends the unit by name. */
export function recordOf(overlays, layer, name) {
    const conventional = recordArtifactPath(layer, name);
    const candidates = [
        ...overlays.filter((overlay) => overlay.artifactPath === conventional),
        ...overlays.filter((overlay) => overlay.artifactPath !== conventional && overlay.target === layer.manifestTarget)
    ];
    for (const overlay of candidates) {
        const operation = overlay.operations.find((candidate) => candidate.op === 'append' &&
            candidate.path.length === layer.listPath.length &&
            candidate.path.every((segment, index) => segment === layer.listPath[index]) &&
            typeof candidate.value === 'object' &&
            candidate.value !== null &&
            !Array.isArray(candidate.value) &&
            candidate.value['name'] === name);
        if (operation !== undefined)
            return { overlay, operation };
    }
    return null;
}
/** The entry a record's value is, read back through the layer. */
export function previousEntry(layer, value) {
    let document = {};
    const path = [...layer.listPath];
    const last = path.pop();
    if (last === undefined)
        return null;
    let holder = document;
    for (const key of path) {
        const next = {};
        holder[key] = next;
        holder = next;
    }
    holder[last] = [value];
    document = { ...document };
    return layer.entries(document)[0] ?? null;
}
/** The type's generator of the guard of a record; a type that answers the layer without one is refused. */
export function guardGenerator(type) {
    const generate = type.generators.bundleGuard;
    if (generate === undefined) {
        throw ckError('TYPE-CAPABILITY', `the project type ${type.id} answers the bundles layer but generates no guard test for a record`, 'report this to the author of the type');
    }
    return generate;
}
/**
 * Rewrite the bundles of codkit.json, canonically. The file is read,
 * rewritten and compared again right before the replace, so an edit that lands
 * in between survives (the way `inputs pin` moves a pin). A list left empty
 * takes its key with it: a patch set without bundles is one without the key.
 * The caller holds the configuration lock.
 */
export function rewriteDeclarations(patchesDir, change) {
    const read = readContainedFile(patchesDir, CONFIG_FILE_NAME, { what: CONFIG_FILE_NAME });
    if (read.state !== 'ok') {
        throw ckError('CONFIG', `${CONFIG_FILE_NAME} does not exist`, 'run from a configured patch set', CONFIG_FILE_NAME);
    }
    const base = parseBaseConfig(parseConfigBytes(read.bytes), CONFIG_FILE_NAME);
    const bundles = change(base.bundles ?? []).map(declarationOf);
    const next = encodeUtf8(serializeBaseConfig({ ...base, bundles: bundles.length === 0 ? undefined : bundles }));
    const current = readContainedFile(patchesDir, CONFIG_FILE_NAME, { what: CONFIG_FILE_NAME });
    if (current.state !== 'ok' || !bytesEqual(current.bytes, read.bytes)) {
        throw ckError('LOCKED', `${CONFIG_FILE_NAME} changed while the declaration was prepared`, 'run the command again; the newer content was kept', CONFIG_FILE_NAME);
    }
    writeContainedFileAtomic(patchesDir, CONFIG_FILE_NAME, { bytes: next, what: CONFIG_FILE_NAME });
}
