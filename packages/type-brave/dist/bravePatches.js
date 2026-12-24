/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-UPSTREAM-BASE */
// Pure-Git parsing helpers for `brave-core` repositories: `.repositories.cfg`,
// unified `.patch` target extraction, dead unlisted patch-directory detection,
// `chrome/VERSION` numeric rewrite, and Plaster / `chromium_src` path mapping.
import { isSafeGnRepoPrefix, isSafeTreePath } from './configSchema.js';
import { parseChromeVersion } from './identity.js';
/** Parse Brave's `patches/.repositories.cfg` in declaration order. */
export function parseRepositoriesCfg(text) {
    const seen = new Set();
    const repos = [];
    const lines = text.split(/\r?\n/u);
    for (let index = 0; index < lines.length; index += 1) {
        const raw = (lines[index] ?? '').trim();
        if (raw === '' || raw.startsWith('#')) {
            continue;
        }
        if (!isSafeGnRepoPrefix(raw)) {
            throw new Error(`patches/.repositories.cfg line ${index + 1}: invalid repository prefix "${raw}" (must be "//" or "//<safe-path>")`);
        }
        if (seen.has(raw)) {
            throw new Error(`patches/.repositories.cfg line ${index + 1}: duplicate repository "${raw}"`);
        }
        seen.add(raw);
        repos.push(raw);
    }
    if (repos.length === 0) {
        throw new Error('patches/.repositories.cfg lists no repositories');
    }
    return repos;
}
/** Flatten a repository-relative target path into Brave's `.patch` filename. */
export function flattenBravePatchName(innerPath) {
    return `${innerPath.replaceAll('/', '-')}.patch`;
}
/** Return the `brave-core`-relative patch path for an upstream target in a repo (`//` or `//<rel>`). */
export function bravePatchPathForTarget(repo, innerPath) {
    const name = flattenBravePatchName(innerPath);
    if (repo === '//') {
        return `patches/${name}`;
    }
    return `patches/${repo.slice(2)}/${name}`;
}
/** Return the `brave-core`-relative Plaster YAML path for a `src`-relative target. */
export function bravePlasterPathForTarget(srcTargetPath) {
    return `rewrite/${srcTargetPath}.yaml`;
}
/** Return the `brave-core`-relative `chromium_src` shadow path for a `src`-relative target. */
export function braveShadowPathForTarget(srcTargetPath) {
    return `chromium_src/${srcTargetPath}`;
}
/**
 * Extract the single repository-relative target path from a unified `.patch` file.
 * Handles add-file (`--- /dev/null`), delete-file (`+++ /dev/null`), C-quoted
 * paths, and `\t<timestamp>` suffixes.
 */
export function extractPatchTargetPath(patchBytes, label) {
    const text = Buffer.from(patchBytes).toString('utf8');
    const lines = text.split(/\r?\n/u);
    const targets = [];
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        if (!line.startsWith('--- '))
            continue;
        const next = lines[index + 1] ?? '';
        if (!next.startsWith('+++ '))
            continue;
        const oldPath = parseDiffHeaderPath(line.slice(4));
        const newPath = parseDiffHeaderPath(next.slice(4));
        const chosen = newPath !== '/dev/null' ? newPath : oldPath;
        if (chosen === null || chosen === '/dev/null') {
            throw new Error(`${label}: patch header has no valid target path`);
        }
        if (!isSafeTreePath(chosen)) {
            throw new Error(`${label}: unsafe patch target path "${chosen}"`);
        }
        if (!targets.includes(chosen)) {
            targets.push(chosen);
        }
    }
    if (targets.length === 0) {
        throw new Error(`${label}: could not locate ---/+++ diff header`);
    }
    if (targets.length > 1) {
        throw new Error(`${label}: multi-file patch touches ${targets.length} files (${targets.join(', ')})`);
    }
    return targets[0] ?? '';
}
function parseDiffHeaderPath(rawHeader) {
    const tab = rawHeader.indexOf('\t');
    const raw = (tab >= 0 ? rawHeader.slice(0, tab) : rawHeader).trim();
    if (raw === '' || raw === '/dev/null') {
        return raw === '' ? null : '/dev/null';
    }
    const unquoted = raw.startsWith('"') && raw.endsWith('"') ? unquoteGitPath(raw.slice(1, -1)) : raw;
    if (unquoted.startsWith('a/') || unquoted.startsWith('b/')) {
        return unquoted.slice(2);
    }
    return unquoted;
}
function unquoteGitPath(inner) {
    const bytes = [];
    for (let i = 0; i < inner.length; i += 1) {
        const ch = inner[i];
        if (ch !== '\\' || i + 1 >= inner.length) {
            bytes.push(...Buffer.from(ch ?? '', 'utf8'));
            continue;
        }
        const next = inner[i + 1] ?? '';
        if (next >= '0' && next <= '7' && i + 3 < inner.length) {
            const oct = inner.slice(i + 1, i + 4);
            if (/^[0-7]{3}$/u.test(oct)) {
                bytes.push(Number.parseInt(oct, 8));
                i += 3;
                continue;
            }
        }
        i += 1;
        switch (next) {
            case 'n':
                bytes.push(10);
                break;
            case 'r':
                bytes.push(13);
                break;
            case 't':
                bytes.push(9);
                break;
            case '"':
                bytes.push(34);
                break;
            case '\\':
                bytes.push(92);
                break;
            default:
                bytes.push(...Buffer.from(next, 'utf8'));
        }
    }
    return Buffer.from(bytes).toString('utf8');
}
/**
 * Detect every `.patch` file under `patches/` whose containing directory is NOT
 * listed in `patches/.repositories.cfg` (for example dead `patches/third_party/tflite/src`).
 */
export function detectUnlistedPatchDirs(allPatchTreeFiles, listedRepos) {
    const expectedDirs = new Set(listedRepos.map((repo) => (repo === '//' ? 'patches' : `patches/${repo.slice(2)}`)));
    const counts = new Map();
    for (const file of allPatchTreeFiles) {
        if (!file.endsWith('.patch'))
            continue;
        const slash = file.lastIndexOf('/');
        const dir = slash < 0 ? '' : file.slice(0, slash);
        if (expectedDirs.has(dir))
            continue;
        counts.set(dir, (counts.get(dir) ?? 0) + 1);
    }
    return [...counts.entries()]
        .sort((left, right) => Buffer.from(left[0], 'utf8').compare(Buffer.from(right[0], 'utf8')))
        .map(([dir, count]) => ({ dir, count }));
}
/**
 * Render Brave's `chrome/VERSION` update while keeping all four fields strictly
 * numeric (`MAJOR=<chromiumMajor>`, `MINOR=<braveMajor>`, `BUILD=<braveMinor>`,
 * `PATCH=<bravePatch>`), matching Brave's `version.py` convention.
 */
export function renderBraveChromeVersion(rawChromeVersionText, bravePackageVersion) {
    const parsedChrome = parseChromeVersion(rawChromeVersionText);
    if (parsedChrome === null) {
        return null;
    }
    const chromeMajor = parsedChrome.split('.')[0];
    const match = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(bravePackageVersion.trim());
    if (chromeMajor === undefined || match === null || match[1] === undefined || match[2] === undefined || match[3] === undefined) {
        return null;
    }
    const rendered = [`MAJOR=${chromeMajor}`, `MINOR=${match[1]}`, `BUILD=${match[2]}`, `PATCH=${match[3]}`, ''].join('\n');
    return new Uint8Array(Buffer.from(rendered, 'utf8'));
}
/** Parse `brave-core`'s `package.json` for `version` and `config.projects.chrome.tag`. */
export function parseBravePackageJson(bytes) {
    const parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
    const version = typeof parsed['version'] === 'string' ? parsed['version'] : null;
    const config = parsed['config'];
    const projects = config?.['projects'];
    const chrome = projects?.['chrome'];
    const chromeTag = typeof chrome?.['tag'] === 'string' ? chrome['tag'] : null;
    return { version, chromeTag };
}
