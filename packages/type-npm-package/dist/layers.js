/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-LAYERS */
// Layer answers for an npm package or workspace monorepo.
import { manifestPathOf, ROOT_MANIFEST_PATH } from './identity.js';
export function overlayTargetsOf(config) {
    const byPath = new Map();
    const addDefault = (path) => {
        if (!byPath.has(path)) {
            byPath.set(path, { path, devChannel: null, stampedKeys: [], allowedKeys: null });
        }
    };
    addDefault(ROOT_MANIFEST_PATH);
    addDefault(manifestPathOf(config.packageRoot));
    for (const declared of config.overlayTargets ?? []) {
        if (typeof declared === 'string') {
            addDefault(declared);
            continue;
        }
        const target = {
            path: declared.path,
            devChannel: null,
            stampedKeys: [],
            allowedKeys: declared.pnpmWorkspace === true || declared.pnpmLockfile === true || declared.npmLockfile === true ? [] : null,
            ...(declared.pnpmWorkspace === true ? { pnpmWorkspace: true } : {}),
            ...(declared.pnpmLockfile === true
                ? {
                    pnpmLockfile: true,
                    allowedRemovals: ['dependencies', 'devDependencies', 'optionalDependencies'],
                    allowedDependencyUpdates: ['dependencies', 'devDependencies', 'optionalDependencies'],
                    allowedDependencyAdditions: ['dependencies', 'devDependencies', 'optionalDependencies']
                }
                : {}),
            ...(declared.npmLockfile === true
                ? {
                    npmLockfile: true,
                    allowedRemovals: ['dependencies', 'devDependencies', 'optionalDependencies'],
                    allowedDependencyUpdates: ['dependencies', 'devDependencies', 'optionalDependencies']
                }
                : {})
        };
        byPath.set(declared.path, target);
    }
    return [...byPath.values()];
}
export function makeLayers(config) {
    return {
        overlayTargets: overlayTargetsOf(config),
        ownExtensions: null,
        serviceOverride: null,
        entryModule: null,
        bundles: null
    };
}
