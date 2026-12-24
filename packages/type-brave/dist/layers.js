/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-LAYERS */
// Layer hooks for Brave-on-Chromium forks: offline `explainPath` reporting
// Brave `.patch`, Plaster `rewrite/*.yaml`, `brave/chromium_src`, and product
// `shadowRoot` overrides; plus `verifyOwn` shadow-root checks.
import { join } from 'node:path';
import { bravePatchPathForTarget, bravePlasterPathForTarget, braveShadowPathForTarget, parseRepositoriesCfg } from './bravePatches.js';
export function shadowUpstreamPath(ownFile, shadowRoot) {
    const prefix = `${shadowRoot}/`;
    if (!ownFile.startsWith(prefix)) {
        return null;
    }
    const rest = ownFile.slice(prefix.length);
    return rest === '' ? null : rest;
}
export function verifyShadowOverrides(context, shadowRoot) {
    const problems = [];
    for (const ownFile of context.ownFiles) {
        const upstreamPath = shadowUpstreamPath(ownFile, shadowRoot);
        if (upstreamPath === null) {
            continue;
        }
        if (!context.upstreamExists(upstreamPath)) {
            problems.push({
                path: `delta/own/${ownFile}`,
                detail: `shadow override delta/own/${ownFile} targets "${upstreamPath}", which does not exist at the configured upstream pin`,
                hint: 'remove the stale shadow override or update its path to match the upstream file'
            });
        }
        if (context.patchedTargets.has(upstreamPath)) {
            problems.push({
                path: `delta/own/${ownFile}`,
                detail: `shadow override delta/own/${ownFile} collides with a .ckpatch targeting the same upstream file "${upstreamPath}"`,
                hint: 'keep one owner per upstream file: either a shadow override or a .ckpatch, not both'
            });
        }
    }
    return problems;
}
function findBraveRepoForTarget(targetPath, listedRepos) {
    let bestRepo = '//';
    let bestRel = '';
    for (const repo of listedRepos) {
        if (repo === '//')
            continue;
        const rel = repo.slice(2);
        if (targetPath.startsWith(`${rel}/`) && rel.length > bestRel.length) {
            bestRepo = repo;
            bestRel = rel;
        }
    }
    return {
        repo: bestRepo,
        innerPath: bestRel === '' ? targetPath : targetPath.slice(bestRel.length + 1)
    };
}
export function explainBravePath(context, config) {
    const layers = [];
    const braveDirName = config.brave.dir;
    const braveSha = config.brave.sha;
    if (context.treeDir !== undefined &&
        context.treeDir !== null &&
        context.readGitFile !== undefined &&
        context.gitPathExists !== undefined) {
        const braveAbs = join(context.treeDir, ...braveDirName.split('/'));
        const cfgBytes = context.readGitFile(braveAbs, braveSha, 'patches/.repositories.cfg');
        let listedRepos = ['//'];
        if (cfgBytes !== null) {
            try {
                listedRepos = parseRepositoriesCfg(Buffer.from(cfgBytes).toString('utf8'));
            }
            catch {
                listedRepos = ['//'];
            }
        }
        const routed = findBraveRepoForTarget(context.path, listedRepos);
        const patchRel = bravePatchPathForTarget(routed.repo, routed.innerPath);
        if (context.gitPathExists(braveAbs, braveSha, patchRel)) {
            layers.push({
                layer: 'upstream-patch',
                artifact: `${braveDirName}/${patchRel}`,
                detail: `Brave upstream patch applied on ${routed.repo} during upstream-base materialization`
            });
        }
        const plasterRel = bravePlasterPathForTarget(context.path);
        if (context.gitPathExists(braveAbs, braveSha, plasterRel)) {
            layers.push({
                layer: 'upstream-plaster',
                artifact: `${braveDirName}/${plasterRel}`,
                detail: `Brave Plaster AST rewrite source for ${context.path}`
            });
        }
        const shadowRel = braveShadowPathForTarget(context.path);
        if (context.gitPathExists(braveAbs, braveSha, shadowRel)) {
            layers.push({
                layer: 'upstream-shadow',
                artifact: `${braveDirName}/${shadowRel}`,
                detail: `Brave chromium_src compile-time override for ${context.path}`
            });
        }
    }
    if (config.shadowRoot !== undefined) {
        const shadowFile = `${config.shadowRoot}/${context.path}`;
        if (context.ownFiles.includes(shadowFile)) {
            layers.push({
                layer: 'shadow-override',
                artifact: `delta/own/${shadowFile}`,
                detail: `compile-time shadow override materialized at ${context.ownRoot}/${shadowFile}`
            });
        }
    }
    return layers;
}
export function makeLayers(config) {
    const shadowRoot = config.shadowRoot;
    return {
        overlayTargets: [],
        ownExtensions: null,
        serviceOverride: null,
        entryModule: null,
        bundles: null,
        ...(shadowRoot === undefined ? {} : { verifyOwn: (context) => verifyShadowOverrides(context, shadowRoot) }),
        explainPath: (context) => explainBravePath(context, config)
    };
}
