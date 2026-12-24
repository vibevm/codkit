/** @scope spec://codkit/modules/codkit/PROP-007#root */
// codkit explain <upstream-path> [--no-blame] - show every layer touching a
// path in application order and attribute line ranges via offline git blame.
import { EXIT_OK, commandFlagGiven, forkResolution, requireProjectType } from '../lib/command.js';
import { explainUpstreamPath } from '../lib/explainEngine.js';
import { ckError } from '../lib/messages.js';
import { formatForkTreeLine } from '../lib/paths.js';
const NO_BLAME = '--no-blame';
async function run(ctx) {
    const targetPath = ctx.args[0];
    if (targetPath === undefined || targetPath === '' || ctx.args.length !== 1) {
        throw ckError('CONFIG', 'explain requires exactly one repository-relative path', 'run: codkit explain <upstream-path>');
    }
    const config = requireConfig(ctx.config);
    const type = requireProjectType(ctx);
    const noBlame = commandFlagGiven(ctx.commandFlags, NO_BLAME);
    let treeDir = null;
    try {
        const resolution = forkResolution(ctx);
        ctx.out.setForkTree(resolution.path, resolution.source);
        ctx.out.info(formatForkTreeLine(resolution));
        treeDir = resolution.path;
    }
    catch {
        treeDir = null;
    }
    const explained = explainUpstreamPath({
        patchesDir: ctx.patchesDir,
        treeDir,
        config,
        type,
        targetPath,
        noBlame
    });
    ctx.out.info(`path: ${explained.path}`);
    if (explained.repo !== '//') {
        const pinNote = explained.repoPinSha === null ? '' : ` (${explained.repoPinSha.slice(0, 8)})`;
        ctx.out.info(`repo: ${explained.repo}${pinNote}`);
    }
    if (explained.layers.length === 0) {
        ctx.out.info('layers: none (unmodified upstream file)');
    }
    else {
        ctx.out.info(`layers (${explained.layers.length}, in application order):`);
        for (const layer of explained.layers) {
            const idPart = layer.id === undefined ? '' : ` [${layer.id}]`;
            ctx.out.info(`  ${layer.layer}${idPart}: ${layer.artifact} — ${layer.detail}`);
        }
    }
    if (explained.blameAvailable) {
        ctx.out.info(`blame (${explained.blameRanges.length} range(s)):`);
        for (const range of explained.blameRanges) {
            const span = range.startLine === range.endLine ? `L${range.startLine}` : `L${range.startLine}-${range.endLine}`;
            const summaryPart = range.summary === '' ? '' : ` ${range.summary}`;
            ctx.out.info(`  ${span.padEnd(11)} ${range.layer.padEnd(16)} ${range.commit.slice(0, 8)}${summaryPart}`);
        }
    }
    else if (explained.blameReason !== null) {
        ctx.out.info(`blame: unavailable (${explained.blameReason})`);
    }
    const data = {
        path: explained.path,
        repo: explained.repo,
        repoPinSha: explained.repoPinSha,
        layers: explained.layers.map((layer) => ({
            layer: layer.layer,
            artifact: layer.artifact,
            ...(layer.id === undefined ? {} : { id: layer.id }),
            detail: layer.detail
        })),
        blameAvailable: explained.blameAvailable,
        blameReason: explained.blameReason,
        blameRanges: explained.blameRanges.map((range) => ({
            startLine: range.startLine,
            endLine: range.endLine,
            commit: range.commit,
            layer: range.layer,
            summary: range.summary
        }))
    };
    ctx.out.setData(data);
    return EXIT_OK;
}
function requireConfig(config) {
    if (config === null) {
        throw ckError('CONFIG', 'codkit.json is required for explain', 'run inside a codkit patch-set repository or pass --patches-dir');
    }
    return config;
}
export const explainCommand = {
    name: 'explain',
    summary: 'list every layer touching an upstream path in application order and attribute line ranges via git blame',
    configMode: 'load',
    maxArgs: 1,
    commandFlags: [NO_BLAME],
    run
};
