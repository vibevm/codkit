/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-CONFIG-FIELD */
// Configuration schema for the `npm-package` project type.
import { isSafeRepoPrefix } from '@codkit/type-api';
import { z } from 'zod';
import { ownRootProblem } from './layout.js';
export const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn'];
const commandSchema = z.union([
    z
        .string()
        .min(1)
        .refine((value) => value.trim().length > 0, 'command must not be blank'),
    z.array(z.string().min(1)).min(1)
]);
const patternListSchema = z.array(z.string().min(1));
const channelSchema = z
    .object({
    channel: z.string().min(1).optional(),
    script: z.string().min(1),
    passStart: patternListSchema.min(1),
    passEnd: patternListSchema.min(1),
    errorLine: patternListSchema.optional(),
    errorCountLine: patternListSchema.optional(),
    falseEndGuards: patternListSchema.optional()
})
    .strict()
    .refine((channel) => (channel.errorLine ?? []).length > 0 || (channel.errorCountLine ?? []).length > 0, {
    message: 'at least one of errorLine or errorCountLine must carry a detector',
    path: ['errorLine']
});
const treePathSchema = z.string().min(1).refine(isSafeTreePath, {
    message: 'must be a path from the tree root, POSIX, without a leading or trailing slash, a backslash or a dot-dot segment'
});
const packageRootSchema = z
    .string()
    .min(1)
    .refine((value) => value === '.' || isSafeTreePath(value), {
    message: 'must be "." or a safe repository-relative POSIX directory path'
});
const overlayTargetSchema = z.union([
    treePathSchema,
    z
        .object({
        path: treePathSchema,
        pnpmWorkspace: z.boolean().optional(),
        pnpmLockfile: z.boolean().optional(),
        npmLockfile: z.boolean().optional()
    })
        .strict()
]);
const upstreamPreservingSchema = z
    .object({
    patchSetLicence: z.string().min(1),
    patchSetLicenceFile: treePathSchema.optional(),
    preservedExpression: z.string().min(1),
    additiveNotice: z
        .string()
        .min(1)
        .refine((value) => !/[\r\n]/u.test(value), 'additiveNotice must be a single line'),
    upstreamLicenceFiles: z.array(treePathSchema).min(1)
})
    .strict();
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
    packageRoot: packageRootSchema.optional(),
    monorepo: z.boolean().optional(),
    packageManager: z.enum(PACKAGE_MANAGERS).optional(),
    commands: z
        .object({
        install: commandSchema.optional(),
        lint: z.array(commandSchema).optional(),
        build: z.array(commandSchema).optional(),
        compile: z.array(channelSchema).min(1).optional(),
        test: z
            .object({
            command: commandSchema,
            ownGlobArg: z.string().min(1).optional()
        })
            .strict()
            .optional(),
        package: z.array(commandSchema).optional()
    })
        .strict()
        .optional(),
    dependencyProof: z.enum(['auto', 'none']).optional(),
    overlayTargets: z.array(overlayTargetSchema).optional(),
    outputs: z.array(z.string().min(1)).optional(),
    packageScratch: z.array(z.string().min(1)).optional(),
    cleanupWhitelist: z.array(z.string().min(1)).optional(),
    patchedRepos: z.array(z.string().refine(isSafeRepoPrefix, { message: 'must be "//" or "//<safe-posix-path>"' })).optional(),
    protectNestedGitRepos: z.boolean().optional(),
    ownBuildOutputs: z.array(z.string().min(1)).optional(),
    identity: z
        .object({
        manifestPath: treePathSchema.optional(),
        nameField: z.string().min(1).optional(),
        tagPattern: z.string().min(1).optional(),
        extraFingerprints: z.array(treePathSchema).optional()
    })
        .strict()
        .optional(),
    licensing: z
        .object({
        upstreamLicenceFile: treePathSchema.optional(),
        upstreamComponent: z
            .string()
            .regex(/^[a-z0-9][a-z0-9-]*$/u)
            .optional(),
        upstreamPreserving: upstreamPreservingSchema.optional()
    })
        .strict()
        .optional()
})
    .strict();
export const PLACEHOLDER_CONFIG = {
    ownRoot: 'own',
    packageRoot: '.',
    packageManager: 'npm'
};
export function argvOf(command) {
    return typeof command === 'string' ? command.split(/\s+/u).filter((word) => word !== '') : command;
}
export function isSafeTreePath(value) {
    if (value.startsWith('/') || value.endsWith('/') || value.includes('\\')) {
        return false;
    }
    return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}
