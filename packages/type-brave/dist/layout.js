/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-LAYOUT */
// Tree layout rules for Brave-on-Chromium forks: nested Git repo protection,
// auto-included `//<brave.dir>`, build/gclient cleanup whitelist, and optional
// touched-upstream file budget.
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
    '/build/util/LASTCHANGE.*'
];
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
        protectNestedGitRepos: true,
        patchedRepos,
        ...(config.maxTouchedUpstreamFiles === undefined ? {} : { maxTouchedUpstreamFiles: config.maxTouchedUpstreamFiles }),
        forbiddenPatchTargets: FORBIDDEN_PATCH_TARGETS
    };
}
