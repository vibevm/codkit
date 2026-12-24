/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-CONFIG-FIELD */
// The schema of `typeConfig` for this type.
//
// The engine validates the universal fields of `codkit.json` and hands the rest
// here; a refusal becomes `CK-E-CONFIG` naming the field. The first field of
// this type is the own root, and it is required and has no default - schema 2
// is the only schema (##VSCODE-OWN-ROOT-CONSTRAINT). The second one is optional
// and is the product's own word about the packaging it wants
// (##VSCODE-QUALITY-IS-A-PRODUCT-ANSWER).
import { isSafeRepoPrefix } from '@codkit/type-api';
import { z } from 'zod';
import { ownRootProblem } from './layout.js';
/**
 * ##VSCODE-QUALITY-IS-A-PRODUCT-ANSWER: the quality channel the packaging of
 * this family bakes into the distributable. The three words are the ones the
 * upstream build itself distinguishes; anything else is a refusal rather than a
 * value handed to a packager that will read it as "not the released channel".
 */
export const QUALITY_CHANNELS = ['stable', 'insider', 'exploration'];
export const PACKAGE_TARGET_IDS = [
    'windows-x64',
    'windows-arm64',
    'linux-x64',
    'linux-arm64',
    'linux-armhf',
    'macos-x64',
    'macos-arm64',
    'linux-x64-tar',
    'linux-x64-deb',
    'linux-x64-rpm',
    'windows-x64-archive',
    'windows-x64-setup-system',
    'windows-x64-setup-user',
    'macos-x64-archive',
    'macos-x64-dmg',
    'macos-arm64-archive',
    'macos-arm64-dmg',
    'server-linux-x64-tar'
];
/** The platforms a package target of this family builds for. */
export const PACKAGE_PLATFORMS = ['windows', 'linux', 'macos'];
/** A tree-relative output pattern: forward slashes, no leading slash, no empty, dot or dot-dot segment. */
export function packagingOutputProblem(value) {
    if (value.includes('\\'))
        return 'must use forward slashes';
    if (value.startsWith('/'))
        return 'must be a path from the tree root, without a leading slash';
    const inner = value.endsWith('/') ? value.slice(0, -1) : value;
    if (inner === '' || inner.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
        return 'must stay inside the tree: no empty, dot or dot-dot segment';
    }
    return null;
}
const withoutNul = z.string().refine((value) => !value.includes('\u0000'), { message: 'must not contain NUL' });
const platformsSchema = z
    .array(z.enum(PACKAGE_PLATFORMS))
    .min(1)
    .refine((values) => new Set(values).size === values.length, { message: 'platforms must be unique' });
const packagingCommandSchema = z.strictObject({
    label: z.string().min(1).optional(),
    command: withoutNul.refine((value) => value !== '', { message: 'must name a program' }),
    args: z.array(withoutNul),
    platforms: platformsSchema.optional()
});
const outputPattern = z.string().superRefine((value, context) => {
    const problem = packagingOutputProblem(value);
    if (problem !== null)
        context.addIssue({ code: 'custom', message: problem });
});
const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const RESERVED_CONTAINER_ENV_VARS = new Set([
    'PATH',
    'HOME',
    'USER',
    'SHELL',
    'TMPDIR',
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'NODE_OPTIONS',
    'DOCKER_HOST',
    'CODKIT_OFFLINE',
    'VSCODE_QUALITY',
    'BUILD_SOURCEVERSION',
    'VSCODE_ARCH'
]);
const containerRunEnvironmentSchema = z
    .array(z
    .string()
    .regex(ENV_VAR_NAME, { message: 'must be a valid environment variable name (letters, digits, underscore)' })
    .refine((name) => !RESERVED_CONTAINER_ENV_VARS.has(name), {
    message: 'is a reserved container or build stamp variable and cannot be overridden via containerRunEnvironment'
}))
    .min(1)
    .refine((values) => new Set(values).size === values.length, {
    message: 'containerRunEnvironment variable names must be unique'
});
const packagingSchema = z.strictObject({
    commands: z.array(packagingCommandSchema).min(1),
    outputs: z.array(z.union([outputPattern, z.strictObject({ path: outputPattern, platforms: platformsSchema })])).optional()
});
export const configSchema = z
    .object({
    ownRoot: z
        .string()
        .min(1)
        .superRefine((value, context) => {
        const problem = ownRootProblem(value);
        if (problem !== null) {
            context.addIssue({ code: 'custom', message: problem });
        }
    }),
    quality: z.enum(QUALITY_CHANNELS).optional(),
    packageTargets: z
        .array(z.enum(PACKAGE_TARGET_IDS))
        .min(1)
        .max(PACKAGE_TARGET_IDS.length)
        .refine((values) => new Set(values).size === values.length, {
        message: 'package target ids must be unique'
    })
        .optional(),
    packaging: packagingSchema.optional(),
    containerRunEnvironment: containerRunEnvironmentSchema.optional(),
    patchedRepos: z.array(z.string().refine(isSafeRepoPrefix, { message: 'must be "//" or "//<safe-posix-path>"' })).optional(),
    protectNestedGitRepos: z.boolean().optional()
})
    .strict();
/** What the type answers for a section that never passed the schema. */
export const PLACEHOLDER_CONFIG = { ownRoot: 'src/vs/patchset' };
