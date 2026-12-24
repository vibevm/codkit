/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-CONFIG-FIELD */
// Zod schema, Origin decommercialization defaults, and placeholders for
// `typeConfig` of the `brave` fork-over-fork project type.
import { z } from 'zod';
export function isSafeTreePath(value) {
    if (value === '' || value.startsWith('/') || value.endsWith('/') || value.includes('\\') || value.includes('\0')) {
        return false;
    }
    const segments = value.split('/');
    return !segments.some((segment) => segment === '' || segment === '.' || segment === '..');
}
export function isSafeGnRepoPrefix(value) {
    if (value === '//') {
        return true;
    }
    if (!value.startsWith('//')) {
        return false;
    }
    return isSafeTreePath(value.slice(2));
}
export const BRAVE_TAG_PATTERN = /^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?$/u;
const SHA40_RE = /^[0-9a-f]{40}$/u;
const BASE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
/** Origin-first GN build flags that compile out commercial Brave features without patches. */
export const BRAVE_ORIGIN_DECOMMERCIALIZE_ARGS = {
    is_brave_origin_branded: true,
    enable_brave_rewards: false,
    enable_brave_ads: false,
    enable_brave_wallet: false,
    enable_ai_chat: false,
    enable_local_ai: false,
    enable_brave_news: false,
    enable_brave_vpn_v1: false,
    enable_brave_vpn_v2: false,
    enable_tor: false,
    enable_brave_talk: false,
    enable_playlist: false,
    enable_speedreader: false,
    enable_brave_wayback_machine: false,
    enable_web_discovery: false,
    enable_psst: false,
    enable_brave_education: false,
    enable_brave_stats_updater: false
};
const safePath = z.string().refine(isSafeTreePath, 'must be a safe POSIX tree-relative path without "." or ".."');
const gnRepoPrefix = z.string().refine(isSafeGnRepoPrefix, 'must be "//" or "//<safe-posix-path>"');
const gnArgValue = z.union([z.string(), z.number().finite(), z.boolean()]);
const braveLayerSchema = z
    .object({
    dir: safePath.default('brave'),
    tag: z.string().regex(BRAVE_TAG_PATTERN, 'must be a Brave release tag like "v1.89.132" or "1.89.132"'),
    sha: z.string().regex(SHA40_RE, 'must be a lowercase 40-hex Git commit SHA'),
    anchorCommit: z.string().regex(SHA40_RE, 'must be a lowercase 40-hex Git commit SHA').optional(),
    applyVersionUpdate: z.boolean().default(true),
    baseKey: z.string().regex(BASE_KEY_RE, 'must contain only [A-Za-z0-9._-]').optional()
})
    .strict();
const gnConfigSchema = z
    .object({
    outDir: safePath.default('out/Default'),
    imports: z.array(z.string().min(1)).default([]),
    args: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u), gnArgValue).default({}),
    targets: z.array(z.string().min(1)).default([]),
    cycleGates: z.array(z.string().min(1)).default([]),
    buildTool: z.enum(['autoninja', 'ninja', 'siso']).default('autoninja')
})
    .strict();
const gclientConfigSchema = z
    .object({
    customVars: z.record(z.string().min(1), z.union([z.string(), z.boolean()])).default({}),
    extraArgs: z.array(z.string().min(1)).default([])
})
    .strict();
const upstreamPreservingSchema = z
    .object({
    patchSetLicence: z.string().min(1),
    patchSetLicenceFile: safePath.optional(),
    preservedExpression: z.string().min(1),
    additiveNotice: z.string().min(1),
    upstreamLicenceFiles: z.array(safePath).min(1)
})
    .strict();
const licensingConfigSchema = z
    .object({
    upstreamLicenceFile: safePath.optional(),
    upstreamComponent: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]*$/u)
        .optional(),
    braveLicenceFile: safePath.optional(),
    upstreamPreserving: upstreamPreservingSchema.optional()
})
    .strict();
export const configSchema = z
    .object({
    ownRoot: safePath,
    brave: braveLayerSchema,
    shadowRoot: safePath.optional(),
    patchedRepos: z.array(gnRepoPrefix).optional(),
    maxTouchedUpstreamFiles: z.number().int().positive().optional(),
    maxTouchedSourceFiles: z.number().int().positive().optional(),
    originProfile: z.boolean().default(true),
    depotToolsDir: z.string().min(1).optional(),
    gn: gnConfigSchema.optional(),
    gclient: gclientConfigSchema.optional(),
    cleanupWhitelist: z.array(z.string().min(1)).optional(),
    licensing: licensingConfigSchema.optional()
})
    .strict();
export const PLACEHOLDER_CONFIG = {
    ownRoot: 'vibevm',
    originProfile: true,
    brave: {
        dir: 'brave',
        tag: 'v0.0.0',
        sha: '0000000000000000000000000000000000000000',
        applyVersionUpdate: true
    }
};
