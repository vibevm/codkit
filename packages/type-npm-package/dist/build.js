/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-BUILD */
// Build, hygiene, test, and packaging answers for an npm package or workspace monorepo.
import { argvOf } from './configSchema.js';
export function toCommand(label, declared) {
    const argv = argvOf(declared);
    const [command, ...args] = argv;
    if (command === undefined)
        return null;
    return { label, command, args };
}
export function watchProfileOf(compile) {
    if (compile === undefined || compile.length === 0)
        return undefined;
    return {
        codkitBuildWatch: 1,
        channels: Object.fromEntries(compile.map((channel) => [
            channel.channel ?? channel.script,
            {
                script: channel.script,
                passStart: channel.passStart,
                passEnd: channel.passEnd,
                errorLine: channel.errorLine ?? [],
                errorCountLine: channel.errorCountLine ?? [],
                falseEndGuards: channel.falseEndGuards ?? []
            }
        ]))
    };
}
export function dependencyProofOf(manager, mode, hasInstall) {
    if (mode === 'none' || !hasInstall) {
        return { receipts: [], manifests: ['package.json'] };
    }
    if (manager === 'pnpm') {
        return {
            receipts: [{ kind: 'file', path: 'node_modules/.modules.yaml' }],
            manifests: ['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package.json']
        };
    }
    if (manager === 'yarn') {
        return {
            receipts: [{ kind: 'file', path: 'node_modules/.yarn-integrity' }],
            manifests: ['yarn.lock', 'package.json']
        };
    }
    return {
        receipts: [{ kind: 'file', path: 'node_modules/.package-lock.json' }],
        manifests: ['package-lock.json', 'package.json']
    };
}
export function makeBuild(config) {
    const manager = config.packageManager ?? 'npm';
    const commands = config.commands ?? {};
    const install = commands.install === undefined ? [] : [toCommand('install', commands.install)].filter(isCommand);
    const lint = (commands.lint ?? []).map((declared, index) => toCommand(`lint ${index + 1}`, declared)).filter(isCommand);
    const buildCommands = (commands.build ?? []).map((declared, index) => toCommand(`build ${index + 1}`, declared)).filter(isCommand);
    const packageCommands = (commands.package ?? []).map((declared, index) => toCommand(`package ${index + 1}`, declared)).filter(isCommand);
    const test = commands.test;
    const watchProfile = watchProfileOf(commands.compile);
    const proofMode = config.dependencyProof ?? 'auto';
    const proof = dependencyProofOf(manager, proofMode, install.length > 0);
    return {
        install,
        dependencyRoots: proof.receipts.length > 0 ? ['node_modules'] : [],
        dependencyProof: proof,
        hygiene: lint,
        ownTests: (ownRoot) => {
            if (test === undefined || ownRoot === '')
                return null;
            const base = toCommand('own tests', test.command);
            if (base === null)
                return null;
            if (test.ownGlobArg === undefined) {
                return base;
            }
            const glob = `${ownRoot}/**/*.test.*`;
            return { ...base, args: [...base.args, test.ownGlobArg, glob] };
        },
        packageBuild: buildCommands,
        packageDistributable: packageCommands,
        packageStamps: [],
        packageOutputs: config.outputs ?? [],
        packageScratch: config.packageScratch ?? [],
        defaultChannels: (commands.compile ?? []).map((channel) => channel.channel ?? channel.script),
        watchProfilePath: null,
        ...(watchProfile === undefined ? {} : { watchProfile }),
        foreignWatcherMarkers: []
    };
}
function isCommand(command) {
    return command !== null;
}
