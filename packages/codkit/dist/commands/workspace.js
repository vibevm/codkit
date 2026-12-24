/** @scope spec://codkit/modules/codkit/PROP-020#WORKSPACE-CLI */
// Thin lifecycle surfaces; registry authority is fixed to the user's Codkit home.
import { mkdirSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { CONFIG_FILE_NAME, parseBaseConfig } from '../lib/configFile.js';
import { runGit } from '../lib/gitx.js';
import { configureProjectType } from '../types/configure.js';
import { resolveProjectType } from '../types/registry.js';
import { createWorkspace } from '../lib/workspaceCreate.js';
import { finishWorkspace } from '../lib/workspaceFinish.js';
import { removeWorkspace } from '../lib/workspaceRemove.js';
import { findWorkspace, readWorkspaceRegistry, workspaceRegistryRoot } from '../lib/workspaceRegistry.js';
import { resolveWorkspaceType } from '../lib/workspaceType.js';
import { commandFlagValue, EXIT_OK, forkResolution, patchesRoot } from '../lib/command.js';
import { ckError } from '../lib/messages.js';
function name(ctx) {
    const value = ctx.args[0];
    if (value === undefined)
        throw ckError('CONFIG', 'workspace name or UUID is required');
    return value;
}
function required(ctx, flag) {
    const value = commandFlagValue(ctx.commandFlags, flag);
    if (value === null || value.trim() === '')
        throw ckError('CONFIG', `workspace create requires ${flag}`);
    return value;
}
function emit(ctx, record) {
    ctx.out.info(`${record.name}: ${record.state} (${record.id})`);
    ctx.out.info(`patchset: ${record.patchset.path}`);
    ctx.out.info(`fork: ${record.fork.path}`);
    ctx.out.setData({ workspace: z.json().parse(record) });
    return EXIT_OK;
}
async function create(ctx) {
    const workspaceName = name(ctx);
    const directory = required(ctx, '--dir');
    const owner = { id: required(ctx, '--owner'), session: required(ctx, '--session') };
    const patchesRepository = patchesRoot(ctx);
    const forkRepository = forkResolution(ctx).path;
    const ref = commandFlagValue(ctx.commandFlags, '--ref');
    const registryRoot = workspaceRegistryRoot();
    mkdirSync(registryRoot, { recursive: true });
    return emit(ctx, createWorkspace({
        registryRoot,
        name: workspaceName,
        directory,
        owner,
        patchesRepository,
        forkRepository,
        ...(ref === null ? {} : { patchsetRef: ref })
    }));
}
async function list(ctx) {
    const registry = readWorkspaceRegistry(workspaceRegistryRoot());
    for (const record of registry.workspaces)
        ctx.out.info(`${record.name}: ${record.state} (${record.id})`);
    ctx.out.setData(z.json().parse(registry));
    return EXIT_OK;
}
async function show(ctx) {
    return emit(ctx, findWorkspace(readWorkspaceRegistry(workspaceRegistryRoot()), name(ctx)));
}
async function finish(ctx) {
    const registryRoot = workspaceRegistryRoot();
    const workspaceName = name(ctx);
    const record = findWorkspace(readWorkspaceRegistry(registryRoot), workspaceName);
    const type = await resolveWorkspaceType(record);
    ctx.out.setProjectType(type.id);
    return emit(ctx, finishWorkspace({ registryRoot, name: workspaceName, type }));
}
async function remove(ctx) {
    const registryRoot = workspaceRegistryRoot();
    const workspaceName = name(ctx);
    const record = findWorkspace(readWorkspaceRegistry(registryRoot), workspaceName);
    const allowGitlinks = await workspaceAllowsGitlinks(record);
    return emit(ctx, removeWorkspace({ registryRoot, name: workspaceName, allowGitlinks }));
}
async function workspaceAllowsGitlinks(record) {
    if (existsSync(record.patchset.path)) {
        try {
            const type = await resolveWorkspaceType(record);
            return type.layout.protectNestedGitRepos === true;
        }
        catch {
            return false;
        }
    }
    // Crash-recovery retry after `patchset-removed`: inspect the preserved
    // finished patchset commit from the common repository directory.
    if (record.state !== 'removing' || record.finished === undefined) {
        return false;
    }
    try {
        const rawType = await resolveProjectType(record.type.id);
        const shown = runGit({
            args: ['--git-dir', record.patchset.commonDirectory, 'show', `${record.finished.patchsetCommit}:${CONFIG_FILE_NAME}`],
            cwd: record.patchset.commonDirectory
        });
        if (shown.status !== 0) {
            return rawType.layout.protectNestedGitRepos === true;
        }
        const cfg = parseBaseConfig(JSON.parse(shown.stdout), CONFIG_FILE_NAME);
        return configureProjectType(rawType, cfg.typeConfig).layout.protectNestedGitRepos === true;
    }
    catch {
        return false;
    }
}
const management = { configMode: 'none', roots: 'none', resolveRoots: false, maxArgs: 1 };
export const workspaceCommands = [
    { ...management, name: 'workspace', summary: 'manage named local patchset/fork worktree pairs', namespace: true, maxArgs: 0, run: list },
    {
        configMode: 'none',
        name: 'workspace create',
        summary: 'create or resume an isolated worktree pair',
        maxArgs: 1,
        commandFlags: ['--dir', '--owner', '--session', '--ref'],
        run: create
    },
    { ...management, name: 'workspace list', summary: 'list the user-controlled workspace registry', maxArgs: 0, run: list },
    { ...management, name: 'workspace show', summary: 'show a workspace record by name or UUID', run: show },
    { ...management, name: 'workspace finish', summary: 'seal clean/save proof for a workspace pair', run: finish },
    { ...management, name: 'workspace remove', summary: 'remove a finished pair while retaining its heads and journal', run: remove }
];
