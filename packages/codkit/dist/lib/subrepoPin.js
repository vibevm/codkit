/** @scope spec://codkit/modules/codkit/PROP-008#root */
// Child-repository upstream pin resolution (gitlink primary, DEPS fallback,
// recursive parent-chain support), pure-FS `.git` / `HEAD` reading, and
// `saved-by-gclient-*` guard helpers.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runGit } from './gitx.js';
import { ckError } from './messages.js';
import { enclosingRepoChain } from './subrepoMap.js';
const SHA40 = /^[0-9a-f]{40}$/u;
/**
 * Pure-FS resolution of a repository's gitdir (supporting both `.git/`
 * directories and linked `.git` pointer files `gitdir: ...`). Zero git spawns.
 */
export function resolveGitDir(repoDir) {
    const dotGit = join(repoDir, '.git');
    if (!existsSync(dotGit)) {
        return null;
    }
    let st;
    try {
        st = statSync(dotGit);
    }
    catch {
        return null;
    }
    if (st.isDirectory()) {
        return dotGit;
    }
    if (!st.isFile()) {
        return null;
    }
    try {
        const raw = readFileSync(dotGit, 'utf8').trim();
        const match = /^gitdir:\s*(.+)$/u.exec(raw);
        if (match === null || match[1] === undefined) {
            return null;
        }
        return resolve(repoDir, match[1].trim());
    }
    catch {
        return null;
    }
}
/** Pure-FS resolution of a repository's `HEAD` 40-hex commit SHA (handles symbolic refs and packed-refs). */
export function readGitHeadSha(repoDir) {
    const gitDir = resolveGitDir(repoDir);
    if (gitDir === null) {
        return null;
    }
    let headRaw;
    try {
        headRaw = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
    }
    catch {
        return null;
    }
    if (SHA40.test(headRaw)) {
        return headRaw;
    }
    if (!headRaw.startsWith('ref:')) {
        return null;
    }
    const refName = headRaw.slice('ref:'.length).trim();
    const commonDir = resolveCommonDir(gitDir);
    for (const base of commonDir === gitDir ? [gitDir] : [gitDir, commonDir]) {
        const refPath = join(base, ...refName.split('/'));
        if (existsSync(refPath)) {
            try {
                const sha = readFileSync(refPath, 'utf8').trim();
                if (SHA40.test(sha))
                    return sha;
            }
            catch {
                // Fall through to packed-refs.
            }
        }
        const packedPath = join(base, 'packed-refs');
        if (existsSync(packedPath)) {
            try {
                const packed = readFileSync(packedPath, 'utf8');
                for (const line of packed.split('\n')) {
                    if (line === '' || line.startsWith('#') || line.startsWith('^'))
                        continue;
                    const space = line.indexOf(' ');
                    if (space === 40 && line.slice(41).trim() === refName) {
                        const sha = line.slice(0, 40);
                        if (SHA40.test(sha))
                            return sha;
                    }
                }
            }
            catch {
                // Ignore unreadable packed-refs.
            }
        }
    }
    return null;
}
function resolveCommonDir(gitDir) {
    const commonFile = join(gitDir, 'commondir');
    if (!existsSync(commonFile)) {
        return gitDir;
    }
    try {
        const rel = readFileSync(commonFile, 'utf8').trim();
        return rel === '' ? gitDir : resolve(gitDir, rel);
    }
    catch {
        return gitDir;
    }
}
/** List every `160000` gitlink entry in `repoDir` at `ref` as `Map<relPath, commitSha>`. */
export function listGitlinkChildren(repoDir, ref = 'HEAD') {
    const listed = runGit({ args: ['ls-tree', '-r', '-z', ref], cwd: repoDir });
    const out = new Map();
    if (listed.status !== 0) {
        return out;
    }
    for (const entry of listed.stdout.split('\0')) {
        if (!entry.startsWith('160000 '))
            continue;
        const tab = entry.indexOf('\t');
        if (tab < 0)
            continue;
        const parts = entry.slice(0, tab).split(' ');
        const oid = parts[2] ?? '';
        const path = entry.slice(tab + 1);
        if (SHA40.test(oid) && path !== '') {
            out.set(path, oid);
        }
    }
    return out;
}
/** Read a single `160000` gitlink commit SHA from `parentDir` at `parentRef`. */
export function readGitlinkSha(parentDir, parentRef, relWithinParent) {
    const listed = runGit({ args: ['ls-tree', '-z', parentRef, '--', relWithinParent], cwd: parentDir });
    if (listed.status !== 0) {
        return null;
    }
    for (const entry of listed.stdout.split('\0')) {
        if (!entry.startsWith('160000 '))
            continue;
        const tab = entry.indexOf('\t');
        if (tab < 0)
            continue;
        const path = entry.slice(tab + 1);
        if (path !== relWithinParent)
            continue;
        const oid = entry.slice(0, tab).split(' ')[2] ?? '';
        if (SHA40.test(oid)) {
            return oid;
        }
    }
    return null;
}
/**
 * Fallback parser for Chromium `DEPS` files when a child repository is pinned in
 * `DEPS` without a `160000` gitlink in `src`. Evaluates simple `vars = { ... }`
 * string literals and `Var('name')` substitutions around `'@'`.
 */
export function parseDepsPin(depsText, repoRelPath) {
    const vars = new Map();
    const varEntry = /['"]([A-Za-z0-9_]+)['"]\s*:\s*['"]([^'"]*)['"]/gu;
    const varsBlock = /\bvars\s*=\s*\{([\s\S]*?)\n\}/u.exec(depsText);
    if (varsBlock !== null && varsBlock[1] !== undefined) {
        for (const match of varsBlock[1].matchAll(varEntry)) {
            if (match[1] !== undefined && match[2] !== undefined) {
                vars.set(match[1], match[2]);
            }
        }
    }
    const candidateKeys = [`src/${repoRelPath}`, repoRelPath];
    for (const key of candidateKeys) {
        const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const keyPattern = new RegExp(`['"]${escaped}['"]\\s*:\\s*([^,\\n}\\]]+(?:\\s*\\+\\s*[^,\\n}\\]]+)*)`, 'u');
        const hit = keyPattern.exec(depsText);
        if (hit !== null && hit[1] !== undefined) {
            const sha = extractShaFromDepsExpr(hit[1], vars);
            if (sha !== null)
                return sha;
        }
        // Dict form: 'src/v8': { 'url': ... + '@' + Var('v8_revision'), ... }
        const dictPattern = new RegExp(`['"]${escaped}['"]\\s*:\\s*\\{([\\s\\S]*?)\\}`, 'u');
        const dictHit = dictPattern.exec(depsText);
        if (dictHit !== null && dictHit[1] !== undefined) {
            const urlHit = /['"]url['"]\s*:\s*([^,\n}]+(?:\s*\+\s*[^,\n}]+)*)/u.exec(dictHit[1]);
            if (urlHit !== null && urlHit[1] !== undefined) {
                const sha = extractShaFromDepsExpr(urlHit[1], vars);
                if (sha !== null)
                    return sha;
            }
        }
    }
    return null;
}
function extractShaFromDepsExpr(expr, vars) {
    const resolved = expr
        .replace(/\bVar\(\s*['"]([A-Za-z0-9_]+)['"]\s*\)/gu, (_, name) => `'${vars.get(name) ?? ''}'`)
        .replace(/['"]\s*\+\s*['"]/gu, '');
    const atSha = /@([0-9a-f]{40})\b/u.exec(resolved);
    return atSha?.[1] ?? null;
}
/**
 * Resolve the upstream pin SHA of nested child repository `repoRelPath` at
 * `srcCommitSha`, checking `externalPins` first (for excluded nested repos or
 * upstream-base child tips) before walking enclosing `160000` gitlink chains.
 */
export function resolveChildPinSha(treeDir, srcCommitSha, repoRelPath, externalPins) {
    const resolved = tryResolveChildPinSha(treeDir, srcCommitSha, repoRelPath, externalPins);
    if (resolved === null) {
        throw ckError('PIN-UNREACHABLE', `cannot resolve upstream pin for sub-repository //${repoRelPath} at ${srcCommitSha.slice(0, 8)}`, 'ensure the sub-repository is pinned as a gitlink or DEPS entry at the current pin and hydrated via gclient sync');
    }
    return resolved;
}
/** Non-throwing variant of `resolveChildPinSha`. */
export function tryResolveChildPinSha(treeDir, srcCommitSha, repoRelPath, externalPins) {
    const override = externalPins?.get(`//${repoRelPath}`);
    if (override !== undefined) {
        return override;
    }
    const chain = enclosingRepoChain(treeDir, repoRelPath);
    let parentCommit = srcCommitSha;
    for (let index = 0; index < chain.length - 1; index += 1) {
        const parentRel = chain[index] ?? '';
        const childRel = chain[index + 1] ?? '';
        const parentDir = parentRel === '' ? treeDir : join(treeDir, ...parentRel.split('/'));
        const relWithinParent = parentRel === '' ? childRel : childRel.slice(parentRel.length + 1);
        let nextSha = readGitlinkSha(parentDir, parentCommit, relWithinParent);
        if (nextSha === null && parentRel === '') {
            const deps = runGit({ args: ['show', `${srcCommitSha}:DEPS`], cwd: treeDir });
            if (deps.status === 0) {
                nextSha = parseDepsPin(deps.stdout, childRel);
            }
        }
        if (nextSha === null) {
            return null;
        }
        parentCommit = nextSha;
    }
    return parentCommit;
}
/** Return any `saved-by-gclient-*` branch names in `repoDir`. */
export function findSavedByGclientBranches(repoDir) {
    if (resolveGitDir(repoDir) === null) {
        return [];
    }
    const result = runGit({
        args: ['for-each-ref', '--format=%(refname:short)', 'refs/heads/saved-by-gclient-*'],
        cwd: repoDir
    });
    if (result.status !== 0) {
        return [];
    }
    return result.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '');
}
/** Refuse loudly if `src` or any initialized child repository carries a `saved-by-gclient-*` branch. */
export function assertNoSavedByGclientBranches(treeDir, childRepoRels) {
    const found = [];
    for (const branch of findSavedByGclientBranches(treeDir)) {
        found.push(`//: ${branch}`);
    }
    for (const rel of [...new Set(childRepoRels)].sort()) {
        const childDir = join(treeDir, ...rel.split('/'));
        for (const branch of findSavedByGclientBranches(childDir)) {
            found.push(`//${rel}: ${branch}`);
        }
    }
    if (found.length > 0) {
        throw ckError('DIRTY-TREE', `unexpected gclient recovery branch(es) found: ${found.join(', ')}`, 'inspect the saved-by-gclient-* branch(es), rescue any needed commits, delete them with git branch -D, then retry');
    }
}
