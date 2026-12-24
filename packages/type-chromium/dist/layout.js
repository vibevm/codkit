/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-LAYOUT */
// Tree layout rules for Chromium-family forks: nested Git repo protection,
// build/gclient cleanup whitelist, and optional touched-upstream file budget.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { oneOwnedDirectory } from '@codkit/type-api';
import { isSafeTreePath } from './configSchema.js';
/** Top-level directories owned by upstream Chromium or build/tool state. */
export const RESERVED_UPSTREAM_TOP_LEVEL = [
    '.git',
    '.cipd',
    '.depot_tools',
    'base',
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
    '/out/',
    '/out*/',
    '/.gclient',
    '/.gclient_entries',
    '/.cipd/',
    '/.depot_tools/',
    '/build/util/LASTCHANGE',
    '/build/util/LASTCHANGE.*',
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
    const outDir = config.gn?.outDir;
    const whitelist = [...DEFAULT_CLEANUP_WHITELIST];
    if (outDir !== undefined) {
        const topOut = `/${outDir.split('/')[0] ?? outDir}/`;
        if (!whitelist.includes(topOut)) {
            whitelist.push(topOut);
        }
    }
    const normalizedPatchedRepos = config.patchedRepos === undefined || config.patchedRepos.length === 0
        ? undefined
        : ['//', ...[...new Set(config.patchedRepos.filter((entry) => entry !== '//'))].sort()];
    return {
        ownRootProblem,
        ownRoots: ({ ownRoot }) => oneOwnedDirectory(ownRoot),
        ownExtensionPath: () => null,
        cleanupWhitelist: whitelist,
        extraCleanupWhitelist: gclientEntriesCleanupWhitelist,
        protectNestedGitRepos: true,
        ...(normalizedPatchedRepos === undefined ? {} : { patchedRepos: normalizedPatchedRepos }),
        ...(config.maxTouchedUpstreamFiles === undefined ? {} : { maxTouchedUpstreamFiles: config.maxTouchedUpstreamFiles }),
        ...(config.maxTouchedSourceFiles === undefined ? {} : { maxTouchedSourceFiles: config.maxTouchedSourceFiles }),
        forbiddenPatchTargets: FORBIDDEN_PATCH_TARGETS
    };
}
