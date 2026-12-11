/** @scope spec://codkit/modules/codkit/PROP-007#root */
// codkit mirror - offline upstream mirror preparation commands.
import { EXIT_ENVIRONMENT, EXIT_OK, commandFlagGiven, commandFlagList, commandFlagValue } from '../lib/command.js';
import { ckError } from '../lib/messages.js';
import { exportNoLfsMirror } from '../lib/mirrorExportNoLfs.js';
const SOURCE = '--source';
const OUT = '--out';
const EXTRA_LFS = '--extra-lfs';
const VERIFY_TAG = '--verify-tag';
const FORCE = '--force';
async function runExportNoLfs(ctx) {
    const sourceFlag = commandFlagValue(ctx.commandFlags, SOURCE);
    const sourceDir = sourceFlag ?? ctx.locations.forkDir?.path ?? null;
    if (sourceDir === null) {
        throw ckError('CONFIG', 'mirror export-no-lfs requires a local source git repository', 'pass --source <dir> (or --fork-dir <dir>)');
    }
    const outDir = commandFlagValue(ctx.commandFlags, OUT);
    if (outDir === null || outDir.trim() === '') {
        throw ckError('CONFIG', 'mirror export-no-lfs requires an output directory', 'usage: codkit mirror export-no-lfs --source <dir> --out <dir> [--extra-lfs <dir>] [--verify-tag <tag>] [--force]');
    }
    const extraLfsDirs = commandFlagList(ctx.commandFlags, EXTRA_LFS);
    const verifyTag = commandFlagValue(ctx.commandFlags, VERIFY_TAG) ?? ctx.config?.pin.tag ?? undefined;
    const force = commandFlagGiven(ctx.commandFlags, FORCE);
    const result = await exportNoLfsMirror({
        sourceDir,
        outDir,
        extraLfsDirs,
        ...(verifyTag === undefined ? {} : { verifyTag }),
        force,
        onInfo: (text) => ctx.out.info(text)
    });
    ctx.out.info(`exported LFS-free mirror to ${result.outDir}: ${result.embeddedLfsObjects} LFS object(s) embedded, ` +
        `${result.cleanedGitattributesFiles} .gitattributes rewrite(s), ${result.remainingLfsPointers} remaining LFS pointer(s)`);
    ctx.out.setData({
        sourceDir: result.sourceDir,
        outDir: result.outDir,
        embeddedLfsObjects: result.embeddedLfsObjects,
        rewrittenLfsPointers: result.rewrittenLfsPointers,
        cleanedGitattributesFiles: result.cleanedGitattributesFiles,
        remainingLfsPointers: result.remainingLfsPointers,
        verifyTag: result.verifyTag,
        sourceTagSha: result.sourceTagSha,
        exportedTagSha: result.exportedTagSha,
        hydratedTreeDigest: result.hydratedTreeDigest
    });
    return EXIT_OK;
}
export const mirrorCommand = {
    name: 'mirror',
    summary: 'offline upstream mirror preparation namespace',
    namespace: true,
    roots: 'none',
    configMode: 'none',
    maxArgs: 0,
    run: async () => EXIT_ENVIRONMENT
};
export const mirrorExportNoLfsCommand = {
    name: 'mirror export-no-lfs',
    summary: 'export a history-preserving LFS-free mirror with verified hydratedTreeDigest',
    roots: 'none',
    configMode: 'load',
    maxArgs: 0,
    commandFlags: [SOURCE, OUT, EXTRA_LFS, VERIFY_TAG, FORCE],
    run: runExportNoLfs
};
