/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-ADVISORY */
// Upgrade advisory readers for Brave-on-Chromium forks: 4 Chromium signals
// plus 4 Brave-specific signals (version, Origin buildflags, .repositories.cfg,
// and network audit allowed-list endpoints).
import { createHash } from 'node:crypto';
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
function digestLines(text) {
    return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)}`;
}
export function makeBraveAdvisoryReaders(braveDir = 'brave') {
    const pkgPath = `${braveDir}/package.json`;
    const originFlagsPath = `${braveDir}/components/brave_origin/buildflags/buildflags.gni`;
    const reposCfgPath = `${braveDir}/patches/.repositories.cfg`;
    const networkAuditPath = `${braveDir}/browser/net/brave_network_audit_allowed_lists.h`;
    return [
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
        },
        {
            id: 'brave-version',
            paths: [pkgPath],
            changeIsNews: false,
            read: (loaded) => {
                const raw = loaded.get(pkgPath);
                if (raw === undefined || raw === null)
                    return null;
                try {
                    const parsed = JSON.parse(raw);
                    return typeof parsed['version'] === 'string' ? parsed['version'] : null;
                }
                catch {
                    return null;
                }
            },
            meaning: (before, after) => `brave-core version moved (${String(before)} -> ${String(after)})`
        },
        {
            id: 'brave-origin-flags',
            paths: [originFlagsPath],
            changeIsNews: true,
            read: (loaded) => {
                const raw = loaded.get(originFlagsPath);
                return raw === undefined || raw === null ? null : digestLines(raw);
            },
            meaning: (before, after) => `Brave Origin buildflags.gni changed (${String(before)} -> ${String(after)}); re-audit decommercialization GN flags`
        },
        {
            id: 'brave-repositories-cfg',
            paths: [reposCfgPath],
            changeIsNews: true,
            read: (loaded) => {
                const raw = loaded.get(reposCfgPath);
                if (raw === undefined || raw === null)
                    return null;
                return raw
                    .split(/\r?\n/u)
                    .map((line) => line.trim())
                    .filter((line) => line !== '' && !line.startsWith('#'))
                    .join(',');
            },
            meaning: (before, after) => `Brave patches/.repositories.cfg changed (${String(before)} -> ${String(after)})`
        },
        {
            id: 'brave-network-endpoints',
            paths: [networkAuditPath],
            changeIsNews: true,
            read: (loaded) => {
                const raw = loaded.get(networkAuditPath);
                if (raw === undefined || raw === null)
                    return null;
                const urls = [...raw.matchAll(/https?:\/\/[^\s"',)]+/gu)].map((match) => match[0]).sort();
                return `${urls.length}:${digestLines(urls.join('\n'))}`;
            },
            meaning: (before, after) => `Brave network audit endpoint list changed (${String(before)} -> ${String(after)}); review Shields, component updater, and Safe Browsing endpoints`
        }
    ];
}
export const BRAVE_ADVISORY_READERS = makeBraveAdvisoryReaders('brave');
export function makeAdvisory(config) {
    return {
        readers: makeBraveAdvisoryReaders(config.brave.dir)
    };
}
