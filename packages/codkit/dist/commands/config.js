/** @scope spec://codkit/modules/codkit/PROP-007#root */
// Configuration commands: explicit schema migration and hydrated pin digest.
import { resolve } from 'node:path';
import { EXIT_ENVIRONMENT, EXIT_OK, commandFlagGiven, commandFlagList, forkResolution, patchesRoot } from '../lib/command.js';
import { encodeUtf8 } from '../lib/bytes.js';
import { CONFIG_FILE_NAME, CONFIG_SCHEMA_VERSION, loadBaseConfig, serializeBaseConfig } from '../lib/configFile.js';
import { applyConfigMigration, readConfigMigration } from '../lib/configMigration.js';
import { writeContainedFileAtomic } from '../lib/containedFile.js';
import { computeHydratedTreeDigest } from '../lib/hydratedTree.js';
import { acquireLock } from '../lib/lock.js';
import { ckError } from '../lib/messages.js';
import { formatForkTreeLine } from '../lib/paths.js';
import { pinKey } from '../lib/pinIdentity.js';
import { resolveTreePin } from '../lib/treeIdentity.js';
const WRITE = '--write';
const EXTRA_LFS = '--extra-lfs';
async function runMigrate(ctx) {
    const patchesDir = patchesRoot(ctx);
    const current = readConfigMigration(patchesDir);
    const write = commandFlagGiven(ctx.commandFlags, WRITE);
    if (write && current.plan.changed) {
        const lock = acquireLock(patchesDir, 'cycle-global', 'config migrate');
        try {
            applyConfigMigration(patchesDir, current.bytes, lock);
        }
        finally {
            lock.release();
        }
    }
    ctx.out.info(current.plan.changed
        ? `config migration: ${current.plan.from} -> 4, ${write ? 'written' : 'preview; use --write to apply'}`
        : 'config migration: already schema 4');
    ctx.out.setData({
        from: current.plan.from,
        to: 4,
        discipline: current.plan.config.discipline ?? null,
        changed: current.plan.changed,
        written: write && current.plan.changed
    });
    return EXIT_OK;
}
async function runPinDigest(ctx) {
    const patchesDir = patchesRoot(ctx);
    const baseConfig = loadBaseConfig(patchesDir);
    if (baseConfig === null) {
        throw ckError('CONFIG', `missing ${CONFIG_FILE_NAME} in ${patchesDir}`, 'create codkit.json before running config pin-digest');
    }
    const resolution = forkResolution(ctx);
    ctx.out.setForkTree(resolution.path, resolution.source);
    ctx.out.info(formatForkTreeLine(resolution));
    if (resolution.warning !== null)
        ctx.out.warn(resolution.warning);
    const extraLfsDirs = commandFlagList(ctx.commandFlags, EXTRA_LFS).map((entry) => resolve(entry));
    const resolved = resolveTreePin(resolution.path, baseConfig);
    const targetSha = resolved?.localSha ?? baseConfig.pin.sha;
    const computed = computeHydratedTreeDigest(resolution.path, targetSha, { extraLfsDirs });
    const write = commandFlagGiven(ctx.commandFlags, WRITE);
    const previous = baseConfig.pin.hydratedTreeDigest ?? null;
    const changed = previous !== computed.digest;
    if (write) {
        if (baseConfig.codkitConfig < CONFIG_SCHEMA_VERSION) {
            throw ckError('CONFIG', `pin.hydratedTreeDigest requires codkitConfig: ${CONFIG_SCHEMA_VERSION} (current file is ${baseConfig.codkitConfig})`, 'run: codkit config migrate --write   before writing pin.hydratedTreeDigest', CONFIG_FILE_NAME);
        }
        if (resolved !== null && resolved.mode === 'hydrated-mirror') {
            throw ckError('CONFIG', 'refusing to write pin.hydratedTreeDigest from a hydrated mirror; compute and write it from a canonical upstream tree', 'point --fork-dir at the canonical upstream fork tree carrying config.pin.sha, then re-run with --write');
        }
        if (changed) {
            const updated = {
                ...baseConfig,
                pin: { ...baseConfig.pin, hydratedTreeDigest: computed.digest }
            };
            const bytes = encodeUtf8(serializeBaseConfig(updated));
            const lock = acquireLock(patchesDir, 'cycle-global', 'config pin-digest');
            try {
                writeContainedFileAtomic(patchesDir, CONFIG_FILE_NAME, { bytes, what: CONFIG_FILE_NAME });
            }
            finally {
                lock.release();
            }
        }
    }
    ctx.out.info(`pin ${pinKey(baseConfig.pin)}@${targetSha.slice(0, 8)}: hydratedTreeDigest = ${computed.digest} ` +
        `(${computed.entryCount} entries, ${computed.lfsPointerCount} LFS pointer(s), ${computed.normalizedGitattributesCount} normalized .gitattributes)`);
    if (write) {
        ctx.out.info(changed ? `updated ${CONFIG_FILE_NAME}` : `${CONFIG_FILE_NAME} already carries this hydratedTreeDigest`);
    }
    else if (changed) {
        ctx.out.info('preview only; pass --write to record pin.hydratedTreeDigest in codkit.json');
    }
    ctx.out.setData({
        pinTag: baseConfig.pin.tag,
        canonicalPinSha: baseConfig.pin.sha,
        localPinSha: targetSha,
        pinResolution: resolved?.mode ?? 'canonical',
        hydratedTreeDigest: computed.digest,
        previousDigest: previous,
        entryCount: computed.entryCount,
        lfsPointerCount: computed.lfsPointerCount,
        normalizedGitattributesCount: computed.normalizedGitattributesCount,
        changed,
        written: write && changed
    });
    return EXIT_OK;
}
export const configCommand = {
    name: 'config',
    summary: 'configuration migration and pin-digest namespace',
    namespace: true,
    configMode: 'none',
    maxArgs: 0,
    run: async () => EXIT_ENVIRONMENT
};
export const configMigrateCommand = {
    name: 'config migrate',
    summary: 'preview or explicitly migrate config v2/v3 to v4',
    configMode: 'none',
    maxArgs: 0,
    commandFlags: [WRITE],
    run: runMigrate
};
export const configPinDigestCommand = {
    name: 'config pin-digest',
    summary: 'compute or write pin.hydratedTreeDigest for no-LFS mirror verification',
    configMode: 'load',
    maxArgs: 0,
    commandFlags: [WRITE, EXTRA_LFS],
    run: runPinDigest
};
