/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-BUILD */
// Build, Origin-first GN args, two-solution gclient orchestration, cycle gates,
// and multi-language guard-test extraction for Brave-on-Chromium forks.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRAVE_ORIGIN_DECOMMERCIALIZE_ARGS } from './configSchema.js';
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const WRITE_ARGS_GN_SCRIPT = join(packageRoot, 'bin', 'write-args-gn.mjs');
const BRAVE_GCLIENT_SYNC_SCRIPT = join(packageRoot, 'bin', 'brave-gclient-sync.mjs');
const CPP_EXTENSIONS = new Set(['.cc', '.cpp', '.cxx', '.c', '.h', '.hh', '.hpp', '.mm', '.m']);
const JS_EXTENSIONS = new Set(['.ts', '.js', '.mjs', '.cjs']);
const GTEST_MACRO = /\b(?:TEST|TEST_F|TEST_P|TYPED_TEST|TYPED_TEST_P|IN_PROC_BROWSER_TEST_F|IN_PROC_BROWSER_TEST_P)\s*\(\s*([A-Za-z0-9_]+)\s*,\s*([A-Za-z0-9_]+)\s*\)/gu;
const CK_UNDERSCORE_ID = /^CK_([a-z][a-z0-9_]*)_([0-9]{3,4})$/u;
const GUARD_UNDERSCORE_ID = /^guard_([a-z][a-z0-9]*)_([a-z][a-z0-9_]*)$/u;
const GUARD_LINE_ID = /\b(?:CK-[a-z][a-z0-9-]*-[0-9]{3,4}|guard\.[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*)\b/gu;
const PY_TEST_DEF = /\bdef\s+test_((?:CK_[a-z][a-z0-9_]*_[0-9]{3,4})|(?:guard_[a-z][a-z0-9]*_[a-z][a-z0-9_]*))\s*\(/gu;
const JS_TEST_CALL = /\b(?:suite|describe|test|it)\s*\(\s*['"`]((?:CK-[a-z][a-z0-9-]*-[0-9]{3,4})|(?:guard\.[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*))['"`]/gu;
function extensionOf(relativePath) {
    const name = relativePath.slice(relativePath.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot).toLowerCase() : '';
}
function normalizeUnderscoreId(raw) {
    const ckMatch = CK_UNDERSCORE_ID.exec(raw);
    if (ckMatch !== null && ckMatch[1] !== undefined && ckMatch[2] !== undefined) {
        return `CK-${ckMatch[1].replaceAll('_', '-')}-${ckMatch[2]}`;
    }
    const guardMatch = GUARD_UNDERSCORE_ID.exec(raw);
    if (guardMatch !== null && guardMatch[1] !== undefined && guardMatch[2] !== undefined) {
        return `guard.${guardMatch[1]}.${guardMatch[2].replaceAll('_', '-')}`;
    }
    return null;
}
/** Extract guard-test IDs across C++ GoogleTest, Python unittest, and TS/JS files without reading binaries. */
export function extractBraveGuardTestIds(relativePaths, read) {
    const ids = new Set();
    for (const rel of relativePaths) {
        const ext = extensionOf(rel);
        const isCpp = CPP_EXTENSIONS.has(ext);
        const isPy = ext === '.py';
        const isJs = JS_EXTENSIONS.has(ext);
        if (!isCpp && !isPy && !isJs) {
            continue;
        }
        const text = read(rel);
        if (text === null) {
            continue;
        }
        if (isCpp) {
            for (const match of text.matchAll(GTEST_MACRO)) {
                const suiteId = normalizeUnderscoreId(match[1] ?? '');
                const testId = normalizeUnderscoreId(match[2] ?? '');
                if (suiteId !== null)
                    ids.add(suiteId);
                if (testId !== null)
                    ids.add(testId);
            }
            for (const line of text.split('\n')) {
                if (/codkit-guard\s*:/u.test(line)) {
                    for (const found of line.matchAll(GUARD_LINE_ID)) {
                        ids.add(found[0]);
                    }
                }
            }
        }
        else if (isPy) {
            for (const match of text.matchAll(PY_TEST_DEF)) {
                const normalized = normalizeUnderscoreId(match[1] ?? '');
                if (normalized !== null)
                    ids.add(normalized);
            }
            for (const line of text.split('\n')) {
                if (/codkit-guard\s*:/u.test(line)) {
                    for (const found of line.matchAll(GUARD_LINE_ID)) {
                        ids.add(found[0]);
                    }
                }
            }
        }
        else if (isJs) {
            for (const match of text.matchAll(JS_TEST_CALL)) {
                if (match[1] !== undefined)
                    ids.add(match[1]);
            }
        }
    }
    return [...ids].sort((left, right) => Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8')));
}
/** Merge Origin decommercialization defaults under user-supplied `gn.args`. */
export function effectiveGnArgs(config) {
    const userArgs = config.gn?.args ?? {};
    if (config.originProfile === false) {
        return { ...userArgs };
    }
    return {
        ...BRAVE_ORIGIN_DECOMMERCIALIZE_ARGS,
        ...userArgs
    };
}
export function writeArgsGnCommand(config) {
    const outDir = config.gn?.outDir ?? 'out/Default';
    const argsJson = JSON.stringify(effectiveGnArgs(config));
    const imports = config.gn?.imports ?? [];
    return {
        label: 'write args.gn',
        command: process.execPath,
        args: [
            WRITE_ARGS_GN_SCRIPT,
            '--out-dir',
            outDir,
            '--args-json',
            argsJson,
            ...(imports.length === 0 ? [] : ['--imports-json', JSON.stringify(imports)])
        ]
    };
}
export function braveGclientSyncCommand(config) {
    const args = [BRAVE_GCLIENT_SYNC_SCRIPT, '--brave-dir', config.brave.dir];
    if (config.depotToolsDir !== undefined) {
        args.push('--depot-tools', config.depotToolsDir);
    }
    args.push('--custom-vars-json', JSON.stringify(config.gclient?.customVars ?? {}));
    args.push('--extra-args-json', JSON.stringify(config.gclient?.extraArgs ?? []));
    const braveRepo = `//${config.brave.dir}`;
    for (const repo of [...new Set(config.patchedRepos ?? [])].sort()) {
        if (repo !== '//' && repo !== braveRepo && repo.startsWith('//')) {
            args.push('--detach-repo', repo.slice(2));
        }
    }
    return {
        label: 'brave gclient sync',
        command: process.execPath,
        args
    };
}
export function dependencyProofOf(config) {
    const outDir = config.gn?.outDir ?? 'out/Default';
    return {
        receipts: [{ kind: 'file', path: `${outDir}/args.gn` }],
        manifests: ['DEPS', 'chrome/VERSION', `${config.brave.dir}/package.json`]
    };
}
export function makeBuild(config) {
    const outDir = config.gn?.outDir ?? 'out/Default';
    const buildTool = config.gn?.buildTool ?? 'autoninja';
    const targets = config.gn?.targets ?? [];
    const cycleGates = config.gn?.cycleGates ?? [];
    const writeArgs = writeArgsGnCommand(config);
    const gnGen = {
        label: 'gn gen',
        command: 'gn',
        args: ['gen', outDir]
    };
    const packageBuild = targets.length === 0
        ? []
        : [
            writeArgs,
            gnGen,
            {
                label: `build ${targets.join(' ')}`,
                command: buildTool,
                args: ['-C', outDir, ...targets]
            }
        ];
    const proof = dependencyProofOf(config);
    return {
        install: [braveGclientSyncCommand(config), writeArgs],
        dependencyRoots: [],
        dependencyProof: proof,
        dependencyProofForTree: () => proof,
        hygiene: [],
        ownTests: () => cycleGates.length === 0
            ? null
            : {
                label: 'brave cycle gates',
                command: buildTool,
                args: ['-C', outDir, ...cycleGates]
            },
        extractGuardTestIds: extractBraveGuardTestIds,
        packageBuild,
        packageDistributable: [],
        packageStamps: [],
        packageOutputs: [],
        packageScratch: [],
        defaultChannels: [],
        watchProfilePath: null,
        foreignWatcherMarkers: ['autoninja', 'ninja', 'siso']
    };
}
