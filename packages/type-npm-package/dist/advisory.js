/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-ADVISORY */
// Upgrade advisory readers for an npm package or workspace monorepo.
import { manifestPathOf, ROOT_MANIFEST_PATH } from './identity.js';
function readJsonField(files, path, field) {
    const raw = files.get(path);
    if (raw === undefined || raw === null)
        return null;
    try {
        const parsed = JSON.parse(raw);
        const value = parsed[field];
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
            return value;
        if (value !== undefined && value !== null && typeof value === 'object')
            return JSON.stringify(value);
        return null;
    }
    catch {
        return null;
    }
}
export function makeAdvisory(config) {
    const targetManifest = manifestPathOf(config.packageRoot);
    const readers = [
        {
            id: 'package-version',
            paths: [targetManifest],
            changeIsNews: false,
            read: (loaded) => readJsonField(loaded, targetManifest, 'version'),
            meaning: (before, after) => `package version changed (${String(before)} -> ${String(after)})`
        },
        {
            id: 'package-license',
            paths: [targetManifest],
            changeIsNews: false,
            read: (loaded) => readJsonField(loaded, targetManifest, 'license'),
            meaning: (before, after) => `upstream licence field changed (${String(before)} -> ${String(after)}); re-verify licence terms`
        },
        {
            id: 'package-manager',
            paths: [ROOT_MANIFEST_PATH],
            changeIsNews: false,
            read: (loaded) => readJsonField(loaded, ROOT_MANIFEST_PATH, 'packageManager'),
            meaning: (before, after) => `packageManager changed (${String(before)} -> ${String(after)})`
        },
        {
            id: 'engines',
            paths: [targetManifest],
            changeIsNews: false,
            read: (loaded) => readJsonField(loaded, targetManifest, 'engines'),
            meaning: (before, after) => `runtime engines changed (${String(before)} -> ${String(after)})`
        },
        {
            id: 'rust-toolchain',
            paths: ['rust-toolchain.toml'],
            changeIsNews: true,
            read: (loaded) => {
                const raw = loaded.get('rust-toolchain.toml');
                if (raw === undefined || raw === null)
                    return null;
                const match = /channel\s*=\s*"([^"]+)"/u.exec(raw);
                return match?.[1] ?? null;
            },
            meaning: (before, after) => `Rust toolchain changed (${String(before)} -> ${String(after)})`
        }
    ];
    return { readers };
}
