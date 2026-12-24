/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-IDENTITY */
// Upstream identity and tree fingerprints for Brave-on-Chromium repositories.
/** Four-part Chromium Stable release tag, e.g. `160.0.8195.60`. */
export const CHROMIUM_TAG_PATTERN = /^\d+\.\d+\.\d+\.\d+$/u;
export const CHROMIUM_TAG_SHAPE = '<major>.<minor>.<build>.<patch>';
export function parseChromeVersion(text) {
    const values = new Map();
    for (const line of text.split(/\r?\n/u)) {
        const match = /^(MAJOR|MINOR|BUILD|PATCH)=(\d+)\s*$/u.exec(line.trim());
        if (match !== null && match[1] !== undefined && match[2] !== undefined) {
            values.set(match[1], match[2]);
        }
    }
    const major = values.get('MAJOR');
    const minor = values.get('MINOR');
    const build = values.get('BUILD');
    const patch = values.get('PATCH');
    if (major === undefined || minor === undefined || build === undefined || patch === undefined) {
        return null;
    }
    return `${major}.${minor}.${build}.${patch}`;
}
export const BRAVE_CHROMIUM_FINGERPRINTS = [
    {
        path: 'chrome/VERSION',
        kind: 'file',
        why: 'Chromium release version stamp (MAJOR/MINOR/BUILD/PATCH)',
        contentProblem: (files) => {
            const content = files.get('chrome/VERSION');
            if (content === undefined || content === null)
                return 'chrome/VERSION could not be read';
            return parseChromeVersion(content) === null ? 'chrome/VERSION does not declare numeric MAJOR, MINOR, BUILD and PATCH fields' : null;
        }
    },
    {
        path: 'DEPS',
        kind: 'file',
        why: 'Chromium gclient DEPS manifest'
    },
    {
        path: '.gn',
        kind: 'file',
        why: 'Chromium GN root configuration'
    },
    {
        path: 'BUILD.gn',
        kind: 'file',
        why: 'Chromium root GN build file'
    },
    {
        path: 'chrome',
        kind: 'directory',
        why: 'Chromium browser source tree'
    }
];
export const identity = {
    tagPattern: CHROMIUM_TAG_PATTERN,
    tagShape: CHROMIUM_TAG_SHAPE,
    fingerprints: BRAVE_CHROMIUM_FINGERPRINTS
};
