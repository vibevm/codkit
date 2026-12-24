/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-ADVISORY */
// Upgrade advisory readers for Chromium-family forks: tracks chrome/VERSION,
// v8_revision in DEPS, Clang revision, and Rust revision across pins.
import { parseChromeVersion } from './identity.js';
function readRegex(files, paths, pattern) {
    for (const path of paths) {
        const raw = files.get(path);
        if (raw === undefined || raw === null)
            continue;
        const match = pattern.exec(raw);
        if (match?.[1] !== undefined)
            return match[1];
    }
    return null;
}
export const CHROMIUM_ADVISORY_READERS = [
    {
        id: 'chrome-version',
        paths: ['chrome/VERSION'],
        changeIsNews: false,
        read: (loaded) => {
            const raw = loaded.get('chrome/VERSION');
            return raw === undefined || raw === null ? null : parseChromeVersion(raw);
        },
        meaning: (before, after) => `Chromium version moved (${String(before)} -> ${String(after)})`
    },
    {
        id: 'v8-revision',
        paths: ['DEPS'],
        changeIsNews: false,
        read: (loaded) => readRegex(loaded, ['DEPS'], /['"]v8_revision['"]\s*:\s*['"]([0-9a-f]{7,40})['"]/u),
        meaning: (before, after) => `V8 revision moved (${String(before)} -> ${String(after)})`
    },
    {
        id: 'clang-revision',
        paths: ['tools/clang/scripts/update.py', 'DEPS'],
        changeIsNews: true,
        read: (loaded) => readRegex(loaded, ['tools/clang/scripts/update.py'], /^\s*CLANG_REVISION\s*=\s*['"]([^'"]+)['"]/mu) ??
            readRegex(loaded, ['DEPS'], /['"]clang_revision['"]\s*:\s*['"]([^'"]+)['"]/u),
        meaning: (before, after) => `Clang toolchain revision changed (${String(before)} -> ${String(after)})`
    },
    {
        id: 'rust-revision',
        paths: ['tools/rust/update_rust.py', 'DEPS'],
        changeIsNews: true,
        read: (loaded) => readRegex(loaded, ['tools/rust/update_rust.py'], /^\s*RUST_REVISION\s*=\s*['"]([^'"]+)['"]/mu) ??
            readRegex(loaded, ['DEPS'], /['"]rust_revision['"]\s*:\s*['"]([^'"]+)['"]/u),
        meaning: (before, after) => `Rust toolchain revision changed (${String(before)} -> ${String(after)})`
    }
];
export const advisory = {
    readers: CHROMIUM_ADVISORY_READERS
};
