/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-UPSTREAM-BASE */
// Pure-Git Brave `UpstreamBaseArea` implementation: plans per-file Brave
// patches and `chrome/VERSION` rewrite from `brave.sha`, verifies Chromium/Brave
// identity in `check-tree`, and guards against Plaster & `chromium_src` collisions.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { planBraveBrandingBatch } from './braveBranding.js';
import { bravePlasterPathForTarget, braveShadowPathForTarget, detectUnlistedPatchDirs, extractPatchTargetPath, parseBravePackageJson, parseRepositoriesCfg, renderBraveChromeVersion } from './bravePatches.js';
import { parseChromeVersion } from './identity.js';
function sanitizeBaseKey(tag, sha, explicit) {
    if (explicit !== undefined)
        return explicit;
    const cleanTag = tag.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'layer';
    return `brave-${cleanTag}-${sha.slice(0, 12)}`;
}
function sha256Hex(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}
function braveRepoDir(treeDir, braveDir) {
    return join(treeDir, ...braveDir.split('/'));
}
export function planBraveUpstreamBase(config, ctx) {
    const braveDir = braveRepoDir(ctx.treeDir, config.brave.dir);
    const braveSha = config.brave.sha;
    const cfgBytes = ctx.readGitFile(braveDir, braveSha, 'patches/.repositories.cfg');
    if (cfgBytes === null) {
        throw new Error(`${config.brave.dir}/patches/.repositories.cfg is absent at ${braveSha.slice(0, 12)}; ensure ${config.brave.dir} is checked out with brave.sha reachable`);
    }
    const listedRepos = parseRepositoriesCfg(Buffer.from(cfgBytes).toString('utf8'));
    const allPatchFiles = ctx.listGitTree(braveDir, braveSha, 'patches');
    const unlisted = detectUnlistedPatchDirs(allPatchFiles, listedRepos);
    const warnings = unlisted.map((entry) => `unlisted Brave patch directory ${config.brave.dir}/${entry.dir} (${entry.count} .patch file(s) not declared in patches/.repositories.cfg)`);
    const hash = createHash('sha256');
    hash.update(`brave-base:v1\0${ctx.rawPinSha}\0${config.brave.dir}\0${config.brave.tag}\0${braveSha}\0`);
    const repos = [];
    const rootRewrites = [];
    const rootBatches = [];
    if (config.brave.applyVersionUpdate !== false) {
        const pkgBytes = ctx.readGitFile(braveDir, braveSha, 'package.json');
        const rawChromeBytes = ctx.readGitFile(ctx.treeDir, ctx.rawPinSha, 'chrome/VERSION');
        if (pkgBytes !== null && rawChromeBytes !== null) {
            const { version } = parseBravePackageJson(pkgBytes);
            if (version !== null) {
                const updated = renderBraveChromeVersion(Buffer.from(rawChromeBytes).toString('utf8'), version);
                if (updated !== null) {
                    rootRewrites.push({
                        id: 'brave/version-update',
                        targetPath: 'chrome/VERSION',
                        bytes: updated,
                        mode: '100644'
                    }, {
                        id: 'brave/version-sidecar',
                        targetPath: 'chrome/VERSION.chromium',
                        bytes: rawChromeBytes,
                        mode: '100644'
                    });
                }
            }
        }
    }
    const brandingBatch = planBraveBrandingBatch(config, ctx, braveDir);
    if (brandingBatch !== null) {
        rootBatches.push(brandingBatch);
    }
    const allDirectPatchPaths = [];
    const repoDirectPatches = new Map();
    for (const repo of listedRepos) {
        const expectedDir = repo === '//' ? 'patches' : `patches/${repo.slice(2)}`;
        const directPatches = allPatchFiles
            .filter((file) => {
            if (!file.endsWith('.patch'))
                return false;
            const slash = file.lastIndexOf('/');
            return (slash < 0 ? '' : file.slice(0, slash)) === expectedDir;
        })
            .sort((left, right) => Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8')));
        repoDirectPatches.set(repo, directPatches);
        for (const file of directPatches)
            allDirectPatchPaths.push(file);
    }
    const patchBlobMap = ctx.readGitFiles !== undefined && allDirectPatchPaths.length > 0 ? ctx.readGitFiles(braveDir, braveSha, allDirectPatchPaths) : null;
    let rootIncluded = false;
    for (const repo of listedRepos) {
        const directPatches = repoDirectPatches.get(repo) ?? [];
        const patches = [];
        hash.update(`repo:${repo}\0`);
        for (const file of directPatches) {
            const patchBytes = patchBlobMap !== null ? (patchBlobMap.get(file) ?? null) : ctx.readGitFile(braveDir, braveSha, file);
            if (patchBytes === null) {
                throw new Error(`cannot read ${config.brave.dir}/${file} at ${braveSha.slice(0, 12)}`);
            }
            const targetPath = extractPatchTargetPath(patchBytes, `${config.brave.dir}/${file}`);
            const id = `${config.brave.dir}/${file}`;
            patches.push({ id, targetPath, patchBytes });
            hash.update(`patch:${id}\0${targetPath}\0${sha256Hex(patchBytes)}\0`);
        }
        const rewrites = repo === '//' ? rootRewrites : [];
        const batches = repo === '//' ? rootBatches : [];
        if (repo === '//')
            rootIncluded = true;
        for (const rw of rewrites) {
            hash.update(`rewrite:${rw.id}\0${rw.targetPath}\0${rw.mode ?? '100644'}\0${sha256Hex(rw.bytes)}\0`);
        }
        for (const batch of batches) {
            hash.update(`batch:${batch.id}\0${batch.subject}\0`);
            for (const entry of batch.files) {
                hash.update(`file:${entry.targetPath}\0${entry.mode ?? '100644'}\0${sha256Hex(entry.bytes)}\0`);
            }
        }
        if (patches.length > 0 || rewrites.length > 0 || batches.length > 0) {
            repos.push({
                repo,
                patches,
                ...(rewrites.length === 0 ? {} : { fileRewrites: rewrites }),
                ...(batches.length === 0 ? {} : { fileBatches: batches })
            });
        }
    }
    if (!rootIncluded && (rootRewrites.length > 0 || rootBatches.length > 0)) {
        hash.update('repo://\0');
        for (const rw of rootRewrites) {
            hash.update(`rewrite:${rw.id}\0${rw.targetPath}\0${rw.mode ?? '100644'}\0${sha256Hex(rw.bytes)}\0`);
        }
        for (const batch of rootBatches) {
            hash.update(`batch:${batch.id}\0${batch.subject}\0`);
            for (const entry of batch.files) {
                hash.update(`file:${entry.targetPath}\0${entry.mode ?? '100644'}\0${sha256Hex(entry.bytes)}\0`);
            }
        }
        repos.unshift({
            repo: '//',
            patches: [],
            ...(rootRewrites.length === 0 ? {} : { fileRewrites: rootRewrites }),
            ...(rootBatches.length === 0 ? {} : { fileBatches: rootBatches })
        });
    }
    const externalRepos = [{ repo: `//${config.brave.dir}`, pinSha: braveSha }];
    hash.update(`ext:///${config.brave.dir}@${braveSha}\0`);
    return {
        baseKey: sanitizeBaseKey(config.brave.tag, braveSha, config.brave.baseKey),
        layerName: 'brave',
        authorName: 'codkit brave-base',
        authorEmail: 'codkit-brave-base@local',
        layerPin: `brave@${config.brave.tag}@${braveSha}`,
        planDigest: `sha256:${hash.digest('hex')}`,
        externalRepos,
        repos,
        warnings
    };
}
export function verifyBraveTree(config, ctx) {
    const braveDir = braveRepoDir(ctx.treeDir, config.brave.dir);
    const braveSha = config.brave.sha;
    const checks = [];
    const pkgBytes = ctx.readGitFile(braveDir, braveSha, 'package.json');
    if (pkgBytes === null) {
        checks.push({
            ok: false,
            name: 'brave-core commit',
            detail: `${config.brave.dir} is missing or does not contain pinned brave.sha ${braveSha.slice(0, 12)}`,
            hint: `checkout brave-core at ${braveSha} inside ${config.brave.dir}`,
            errorCode: 'PIN-UNREACHABLE'
        });
        return checks;
    }
    checks.push({
        ok: true,
        name: 'brave-core commit',
        detail: `${config.brave.dir}@${braveSha.slice(0, 12)} is reachable`
    });
    if (config.brave.anchorCommit !== undefined) {
        const anchorReachable = ctx.readGitFile(braveDir, config.brave.anchorCommit, 'package.json') !== null ||
            ctx.listGitTree(braveDir, config.brave.anchorCommit).length > 0;
        checks.push(anchorReachable
            ? {
                ok: true,
                name: 'brave-core anchor',
                detail: `anchor ${config.brave.anchorCommit.slice(0, 12)} is reachable in ${config.brave.dir}`
            }
            : {
                ok: false,
                name: 'brave-core anchor',
                detail: `configured brave.anchorCommit ${config.brave.anchorCommit.slice(0, 12)} is not present in ${config.brave.dir}`,
                hint: `verify ${config.brave.dir} is a brave-core repository`,
                errorCode: 'NOT-UPSTREAM'
            });
    }
    let parsedPkg;
    try {
        parsedPkg = parseBravePackageJson(pkgBytes);
    }
    catch (error) {
        checks.push({
            ok: false,
            name: 'brave-core chrome tag',
            detail: `cannot parse ${config.brave.dir}/package.json: ${error instanceof Error ? error.message : String(error)}`,
            errorCode: 'CONFIG'
        });
        return checks;
    }
    const rawChromeBytes = ctx.readGitFile(ctx.treeDir, ctx.rawPinSha, 'chrome/VERSION');
    const rawChromeVersion = rawChromeBytes === null ? null : parseChromeVersion(Buffer.from(rawChromeBytes).toString('utf8'));
    if (parsedPkg.chromeTag === null) {
        checks.push({
            ok: false,
            name: 'brave-core chrome tag',
            detail: `${config.brave.dir}/package.json does not declare config.projects.chrome.tag`,
            hint: 'point typeConfig.brave.sha at a brave-core release commit',
            errorCode: 'CONFIG'
        });
    }
    else if (rawChromeVersion === null || parsedPkg.chromeTag !== rawChromeVersion) {
        checks.push({
            ok: false,
            name: 'brave-core chrome tag',
            detail: `${config.brave.dir}/package.json pins Chromium ${parsedPkg.chromeTag}, but raw pin ${ctx.rawPinSha.slice(0, 12)} has chrome/VERSION ${rawChromeVersion ?? 'unreadable'}`,
            hint: 'align codkit.json pin.sha/pin.tag with typeConfig.brave.sha',
            errorCode: 'CONFIG'
        });
    }
    else {
        checks.push({
            ok: true,
            name: 'brave-core chrome tag',
            detail: `${config.brave.dir} matches Chromium ${rawChromeVersion}`
        });
    }
    const cfgBytes = ctx.readGitFile(braveDir, braveSha, 'patches/.repositories.cfg');
    if (cfgBytes === null) {
        checks.push({
            ok: false,
            name: 'brave repositories config',
            detail: `${config.brave.dir}/patches/.repositories.cfg is missing at ${braveSha.slice(0, 12)}`,
            errorCode: 'CONFIG'
        });
    }
    else {
        try {
            const repos = parseRepositoriesCfg(Buffer.from(cfgBytes).toString('utf8'));
            checks.push({
                ok: true,
                name: 'brave repositories config',
                detail: `patches/.repositories.cfg lists ${repos.length} repository entry/entries`
            });
        }
        catch (error) {
            checks.push({
                ok: false,
                name: 'brave repositories config',
                detail: error instanceof Error ? error.message : String(error),
                errorCode: 'CONFIG'
            });
        }
    }
    return checks;
}
export function verifyBraveDelta(config, ctx) {
    const problems = [];
    const braveDir = braveRepoDir(ctx.treeDir, config.brave.dir);
    const braveSha = config.brave.sha;
    const patchPrefix = `${config.brave.dir}/patches/`;
    for (const target of [...ctx.patchedTargets].sort()) {
        if (!target.startsWith(patchPrefix) || !target.endsWith('.patch')) {
            continue;
        }
        const innerPatchPath = target.slice(config.brave.dir.length + 1);
        const patchBytes = ctx.readGitFile(braveDir, braveSha, innerPatchPath);
        if (patchBytes === null)
            continue;
        let srcTarget;
        try {
            const extracted = extractPatchTargetPath(patchBytes, target);
            const subPath = innerPatchPath.slice('patches/'.length);
            const lastSlash = subPath.lastIndexOf('/');
            const repoSubdir = lastSlash < 0 ? '' : subPath.slice(0, lastSlash);
            srcTarget = repoSubdir === '' ? extracted : `${repoSubdir}/${extracted}`;
        }
        catch {
            continue;
        }
        const plasterPath = bravePlasterPathForTarget(srcTarget);
        if (ctx.readGitFile(braveDir, braveSha, plasterPath) !== null) {
            problems.push({
                code: 'BRAVE-PLASTER-COLLISION',
                path: target,
                detail: `${target} is generated from Plaster rule ${config.brave.dir}/${plasterPath}; hand-patching the generated .patch file causes drift`,
                hint: `patch ${config.brave.dir}/${plasterPath} (or patch ${srcTarget} directly on top of the upstream-base layer) instead of ${target}`
            });
        }
    }
    if (config.shadowRoot !== undefined) {
        const shadowPrefix = `${config.shadowRoot}/`;
        for (const ownFile of [...ctx.ownFiles].sort()) {
            if (!ownFile.startsWith(shadowPrefix))
                continue;
            const upstreamPath = ownFile.slice(shadowPrefix.length);
            if (upstreamPath === '')
                continue;
            const braveShadow = braveShadowPathForTarget(upstreamPath);
            if (ctx.readGitFile(braveDir, braveSha, braveShadow) !== null) {
                problems.push({
                    code: 'BRAVE-SHADOW-COLLISION',
                    path: `delta/own/${ownFile}`,
                    detail: `shadow override delta/own/${ownFile} collides with existing ${config.brave.dir}/${braveShadow}`,
                    hint: `patch ${config.brave.dir}/${braveShadow} (with # repo: //${config.brave.dir}) instead of adding a duplicate shadowRoot override`
                });
            }
        }
    }
    return problems;
}
export function makeUpstreamBase(config, reconfigure) {
    return {
        plan: (ctx) => planBraveUpstreamBase(config, ctx),
        verifyTree: (ctx) => verifyBraveTree(config, ctx),
        verifyDelta: (ctx) => verifyBraveDelta(config, ctx),
        ...(reconfigure === undefined
            ? {}
            : {
                withLayerRef: (ctx) => {
                    const braveDir = braveRepoDir(ctx.treeDir, config.brave.dir);
                    const sha = ctx.resolveGitCommit(braveDir, ctx.ref);
                    if (sha === null) {
                        throw new Error(`secondary upstream ref ${ctx.ref} does not resolve to a local commit in ${config.brave.dir}`);
                    }
                    return reconfigure({
                        ...config,
                        brave: {
                            ...config.brave,
                            sha,
                            tag: ctx.ref
                        }
                    });
                }
            })
    };
}
