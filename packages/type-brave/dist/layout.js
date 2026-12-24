/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-LAYOUT */
// Tree layout rules for Brave-on-Chromium forks: nested Git repo protection,
// auto-included `//<brave.dir>`, build/gclient cleanup whitelist, and optional
// touched-upstream file budget.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { oneOwnedDirectory } from '@codkit/type-api';
import { isSafeTreePath } from './configSchema.js';
/** Top-level directories owned by Chromium, Brave, or build/tool state. */
export const RESERVED_UPSTREAM_TOP_LEVEL = [
    '.git',
    '.cipd',
    '.depot_tools',
    'base',
    'brave',
    'build',
    'buildtools',
    'chrome',
    'components',
    'content',
    'net',
    'out',
    'services',
    'third_party',
    'tools',
    'ui',
    'v8'
];
export const DEFAULT_CLEANUP_WHITELIST = [
    '/brave/',
    '/out/',
    '/out*/',
    '/.gclient',
    '/.gclient_entries',
    '/.cipd/',
    '/.depot_tools/',
    '/build/util/LASTCHANGE',
    '/build/util/LASTCHANGE.*',
    '/build/config/siso/brave_siso_config.star',
    '/chrome/app/theme/brave/',
    '/chrome/app/theme/brave_origin/',
    '/chrome/app/theme/default_100_percent/brave/',
    '/chrome/app/theme/default_100_percent/brave_origin/',
    '/chrome/app/theme/default_200_percent/brave/',
    '/chrome/app/theme/default_200_percent/brave_origin/',
    '/chrome/app/brave*_strings.grd',
    '/chrome/app/settings_brave_strings.grdp',
    '/components/components_brave*_strings.grd',
    '/components/vector_icons/brave/',
    '/components/vector_icons/brave_origin/',
    '/chrome/installer/setup/brave_behaviors.cc',
    '/chrome/installer/setup/brave_origin_behaviors.cc',
    '/third_party/siso/'
];
/**
 * Read sibling `.gclient_entries` so `--fresh` cleanup preserves every hydrated
 * non-Git CIPD/GCS DEPS directory (clang, rust-toolchain, sysroots, gn, node).
 */
export function gclientEntriesCleanupWhitelist(treeDir) {
    const found = new Set();
    for (const candidate of [join(dirname(treeDir), '.gclient_entries'), join(treeDir, '.gclient_entries')]) {
        if (!existsSync(candidate))
            continue;
        let text;
        try {
            text = readFileSync(candidate, 'utf8');
        }
        catch {
            continue;
        }
        for (const match of text.matchAll(/^\s*['"]([^'"]+)['"]\s*:/gmu)) {
            const rawKey = match[1] ?? '';
            const dirPart = rawKey.split(':', 1)[0] ?? '';
            if (!dirPart.startsWith('src/'))
                continue;
            const rel = dirPart.slice('src/'.length).replace(/\/+$/u, '');
            if (rel === '' || !isSafeTreePath(rel) || /[*?[\]\\]/u.test(rel))
                continue;
            found.add(`/${rel}/`);
        }
    }
    return [...found].sort();
}
export const FORBIDDEN_PATCH_TARGETS = ['chrome/VERSION', '.gclient', '.gclient_entries'];
export function ownRootProblem(ownRoot) {
    if (!isSafeTreePath(ownRoot)) {
        return 'ownRoot must be a safe POSIX tree-relative path without leading/trailing slashes or ".."';
    }
    const top = ownRoot.split('/')[0] ?? '';
    if (RESERVED_UPSTREAM_TOP_LEVEL.includes(top)) {
        return `ownRoot "${ownRoot}" sits inside reserved upstream/tool directory "${top}"; choose a dedicated top-level product directory (for example "vibevm")`;
    }
    return null;
}
export function makeLayout(config) {
    const braveDir = config.brave.dir;
    const braveRepo = `//${braveDir}`;
    const outDir = config.gn?.outDir;
    const whitelist = [...DEFAULT_CLEANUP_WHITELIST];
    const braveEntry = `/${braveDir}/`;
    if (!whitelist.includes(braveEntry)) {
        whitelist.push(braveEntry);
    }
    if (outDir !== undefined) {
        const topOut = `/${outDir.split('/')[0] ?? outDir}/`;
        if (!whitelist.includes(topOut)) {
            whitelist.push(topOut);
        }
    }
    for (const extra of config.cleanupWhitelist ?? []) {
        if (!whitelist.includes(extra)) {
            whitelist.push(extra);
        }
    }
    const childRepos = [...new Set([braveRepo, ...(config.patchedRepos ?? []).filter((entry) => entry !== '//')])].sort();
    const patchedRepos = ['//', ...childRepos];
    return {
        ownRootProblem: (candidate) => {
            const base = ownRootProblem(candidate);
            if (base !== null)
                return base;
            const top = candidate.split('/')[0] ?? '';
            const braveTop = braveDir.split('/')[0] ?? '';
            if (top === braveTop) {
                return `ownRoot "${candidate}" collides with configured brave.dir "${braveDir}"`;
            }
            return null;
        },
        ownRoots: ({ ownRoot }) => oneOwnedDirectory(ownRoot),
        ownExtensionPath: () => null,
        cleanupWhitelist: whitelist,
        extraCleanupWhitelist: gclientEntriesCleanupWhitelist,
        protectNestedGitRepos: true,
        patchedRepos,
        ...(config.maxTouchedUpstreamFiles === undefined ? {} : { maxTouchedUpstreamFiles: config.maxTouchedUpstreamFiles }),
        ...(config.maxTouchedSourceFiles === undefined ? {} : { maxTouchedSourceFiles: config.maxTouchedSourceFiles }),
        forbiddenPatchTargets: FORBIDDEN_PATCH_TARGETS
    };
}
