/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-CONFIG-FIELD */
// Zod schema and defaults for `typeConfig` of the `chromium` project type.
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
const safePath = z.string().refine(isSafeTreePath, 'must be a safe POSIX tree-relative path without "." or ".."');
const gnRepoPrefix = z.string().refine(isSafeGnRepoPrefix, 'must be "//" or "//<safe-posix-path>"');
const gnArgValue = z.union([z.string(), z.number().finite(), z.boolean()]);
const gnConfigSchema = z
    .object({
    outDir: safePath.default('out/Default'),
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
    upstreamPreserving: upstreamPreservingSchema.optional()
})
    .strict();
export const configSchema = z
    .object({
    ownRoot: safePath,
    shadowRoot: safePath.optional(),
    patchedRepos: z.array(gnRepoPrefix).optional(),
    maxTouchedUpstreamFiles: z.number().int().positive().optional(),
    maxTouchedSourceFiles: z.number().int().positive().optional(),
    depotToolsDir: z.string().min(1).optional(),
    gn: gnConfigSchema.optional(),
    gclient: gclientConfigSchema.optional(),
    licensing: licensingConfigSchema.optional()
})
    .strict();
export const PLACEHOLDER_CONFIG = {
    ownRoot: 'vibevm'
};
