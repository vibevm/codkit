/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-UPSTREAM-BASE */
// Pure-Git planner for Brave's branding & l10n file overlay (`branding.js` +
// `l10nUtil.ts`): resolves GRD/GRDP `<part>` trees, XTB translation bundles,
// branded themes, vector icons, and WebUI resources directly from Git blobs
// without running Node, pnpm, or Brave's build toolchain.
import { posix } from 'node:path';
const GRD_PART_RE = /<part\b[^>]*\bfile="([^"]+)"/gu;
const GENERATED_RESOURCES_EXCLUDES = new Set(['chromeos_strings.grdp']);
const AUTO_GENERATED_GRD_ROOTS = [
    { chromium: 'components/components_strings.grd', brave: 'components/components_strings.grd' },
    { chromium: 'extensions/strings/extensions_strings.grd', brave: 'extensions/strings/extensions_strings.grd' },
    { chromium: 'components/privacy_sandbox/privacy_sandbox_strings.grd', brave: 'components/privacy_sandbox/privacy_sandbox_strings.grd' },
    { chromium: 'chrome/app/generated_resources.grd', brave: 'app/generated_resources.grd', exclude: GENERATED_RESOURCES_EXCLUDES },
    { chromium: 'chrome/app/resources/locale_settings_linux.grd', brave: 'app/resources/locale_settings_linux.grd' },
    { chromium: 'chrome/app/resources/locale_settings_mac.grd', brave: 'app/resources/locale_settings_mac.grd' },
    { chromium: 'chrome/app/resources/locale_settings_win.grd', brave: 'app/resources/locale_settings_win.grd' },
    {
        chromium: 'chrome/browser/ui/android/strings/android_chrome_strings.grd',
        brave: 'browser/ui/android/strings/android_chrome_strings.grd'
    },
    { chromium: 'ui/android/java/strings/android_ui_strings.grd', brave: 'ui/android/java/strings/android_ui_strings.grd' },
    {
        chromium: 'chrome/android/features/tab_ui/java/strings/android_chrome_tab_ui_strings.grd',
        brave: 'android/features/tab_ui/java/strings/android_chrome_tab_ui_strings.grd'
    },
    {
        chromium: 'components/webapps/browser/android/android_webapps_strings.grd',
        brave: 'components/webapps/browser/android/android_webapps_strings.grd'
    },
    {
        chromium: 'components/browser_ui/strings/android/browser_ui_strings.grd',
        brave: 'components/browser_ui/strings/android/browser_ui_strings.grd'
    },
    {
        chromium: 'components/permissions/android/permissions_android_strings.grd',
        brave: 'components/permissions/android/permissions_android_strings.grd'
    },
    {
        chromium: 'chrome/browser/keyboard_accessory/android/internal/java/strings/android_keyboard_accessory_strings.grd',
        brave: 'browser/keyboard_accessory/android/internal/java/strings/android_keyboard_accessory_strings.grd'
    }
];
const FIXED_FILE_COPIES = [
    ['app/settings_brave_strings.grdp', 'chrome/app/settings_chromium_strings.grdp'],
    ['app/settings_brave_strings.grdp', 'chrome/app/settings_brave_strings.grdp'],
    ['app/brave_strings.grd', 'chrome/app/chromium_strings.grd'],
    ['app/brave_strings.grd', 'chrome/app/brave_strings.grd'],
    ['app/brave_origin_strings.grd', 'chrome/app/brave_origin_strings.grd'],
    ['components/components_brave_strings.grd', 'components/components_chromium_strings.grd'],
    ['components/components_brave_strings.grd', 'components/components_brave_strings.grd'],
    ['components/components_brave_origin_strings.grd', 'components/components_brave_origin_strings.grd'],
    ['chromium_src/chrome/installer/setup/brave_behaviors.cc', 'chrome/installer/setup/brave_behaviors.cc'],
    ['chromium_src/chrome/installer/setup/brave_origin_behaviors.cc', 'chrome/installer/setup/brave_origin_behaviors.cc'],
    ['ui/webui/resources/css/text_defaults_md.css', 'ui/webui/resources/css/text_defaults_md.css']
];
const FIXED_DIR_COPIES = [
    ['app/resources', 'chrome/app/resources'],
    ['components/strings', 'components/strings'],
    ['extensions/strings', 'extensions/strings'],
    ['browser/ui/android/strings/translations', 'chrome/browser/ui/android/strings/translations'],
    ['ui/android/java/strings/translations', 'ui/android/java/strings/translations'],
    ['components/permissions/android/translations', 'components/permissions/android/translations'],
    [
        'browser/keyboard_accessory/android/internal/java/strings/translations',
        'chrome/browser/keyboard_accessory/android/internal/java/strings/translations'
    ],
    ['android/features/tab_ui/java/strings/translations', 'chrome/android/features/tab_ui/java/strings/translations'],
    ['app/theme/brave', 'chrome/app/theme/brave'],
    ['app/theme/brave_origin', 'chrome/app/theme/brave_origin'],
    ['app/theme/default_100_percent/brave', 'chrome/app/theme/default_100_percent/brave'],
    ['app/theme/default_100_percent/brave_origin', 'chrome/app/theme/default_100_percent/brave_origin'],
    ['app/theme/default_200_percent/brave', 'chrome/app/theme/default_200_percent/brave'],
    ['app/theme/default_200_percent/brave_origin', 'chrome/app/theme/default_200_percent/brave_origin'],
    ['build/chromium/resources', ''],
    ['components/vector_icons/brave', 'components/vector_icons/brave'],
    ['components/vector_icons/brave_origin', 'components/vector_icons/brave_origin']
];
function readFilesBatch(ctx, repoDir, ref, paths) {
    if (paths.length === 0)
        return new Map();
    if (ctx.readGitFiles !== undefined) {
        return ctx.readGitFiles(repoDir, ref, paths);
    }
    const out = new Map();
    for (const path of new Set(paths)) {
        const bytes = ctx.readGitFile(repoDir, ref, path);
        if (bytes !== null)
            out.set(path, bytes);
    }
    return out;
}
function normalizeJoined(baseDir, rel) {
    const joined = posix.normalize(baseDir === '' || baseDir === '.' ? rel : `${baseDir}/${rel}`);
    if (joined === '' || joined.startsWith('/') || joined === '..' || joined.startsWith('../'))
        return null;
    return joined;
}
function collectGrdPairs(ctx, braveFiles, destToSource) {
    let frontier = AUTO_GENERATED_GRD_ROOTS.filter((root) => braveFiles.has(root.brave));
    const visited = new Set();
    while (frontier.length > 0) {
        const toRead = [];
        for (const item of frontier) {
            if (visited.has(item.chromium))
                continue;
            visited.add(item.chromium);
            if (braveFiles.has(item.brave)) {
                destToSource.set(item.chromium, item.brave);
            }
            toRead.push(item);
        }
        if (toRead.length === 0)
            break;
        const blobs = readFilesBatch(ctx, ctx.treeDir, ctx.rawPinSha, toRead.map((item) => item.chromium));
        const next = [];
        for (const item of toRead) {
            const bytes = blobs.get(item.chromium);
            if (bytes === undefined)
                continue;
            const text = Buffer.from(bytes).toString('utf8');
            const chromiumDir = posix.dirname(item.chromium);
            const braveDir = posix.dirname(item.brave);
            for (const match of text.matchAll(GRD_PART_RE)) {
                const partFile = match[1];
                if (partFile === undefined || (item.exclude !== undefined && item.exclude.has(partFile)))
                    continue;
                const nextChromium = normalizeJoined(chromiumDir, partFile);
                const nextBrave = normalizeJoined(braveDir, partFile);
                if (nextChromium !== null && nextBrave !== null && !visited.has(nextChromium)) {
                    next.push({
                        chromium: nextChromium,
                        brave: nextBrave,
                        ...(item.exclude === undefined ? {} : { exclude: item.exclude })
                    });
                }
            }
        }
        frontier = next;
    }
}
/**
 * Compute Brave's deterministic branding and l10n file overlay (`branding.js` +
 * `l10nUtil.ts`) strictly from Git blobs at `(rawPinSha, brave.sha)`. Returns
 * `null` when the pinned `brave` tree carries no branding/l10n overlay files.
 */
export function planBraveBrandingBatch(config, ctx, braveDir) {
    const braveSha = config.brave.sha;
    const prefixes = [
        'app',
        'components',
        'extensions',
        'build/chromium/resources',
        'chromium_src/chrome/installer/setup',
        'ui/webui/resources/css',
        'browser/ui/android/strings',
        'ui/android/java/strings',
        'android/features/tab_ui/java/strings',
        'browser/keyboard_accessory/android/internal/java/strings'
    ];
    const braveFileList = [];
    for (const prefix of prefixes) {
        for (const entry of ctx.listGitTree(braveDir, braveSha, prefix)) {
            braveFileList.push(entry);
        }
    }
    if (braveFileList.length === 0)
        return null;
    const braveFiles = new Set(braveFileList);
    // Map targetPath (in root Chromium tree) -> sourcePath (in brave repo).
    // Later assignments follow Brave's `branding.js` precedence order.
    const destToSource = new Map();
    collectGrdPairs(ctx, braveFiles, destToSource);
    for (const [srcRel, dstRel] of FIXED_FILE_COPIES) {
        if (braveFiles.has(srcRel)) {
            destToSource.set(dstRel, srcRel);
        }
    }
    for (const [fromPrefix, toPrefix] of FIXED_DIR_COPIES) {
        const prefixWithSlash = `${fromPrefix}/`;
        for (const file of braveFileList) {
            if (!file.startsWith(prefixWithSlash))
                continue;
            const tail = file.slice(prefixWithSlash.length);
            if (fromPrefix === 'build/chromium/resources' && tail === 'README.md')
                continue;
            const target = toPrefix === '' ? tail : `${toPrefix}/${tail}`;
            destToSource.set(target, file);
        }
    }
    const branding = config.originProfile === false ? 'brave' : 'brave_origin';
    for (const scale of ['default_100_percent', 'default_200_percent']) {
        const logoPairs = [
            [`app/theme/${scale}/${branding}/product_logo_name_48.png`, `components/resources/${scale}/chromium/product_logo.png`],
            [`app/theme/${scale}/${branding}/product_logo_white.png`, `components/resources/${scale}/chromium/product_logo_white.png`],
            [`app/theme/${scale}/${branding}/product_logo_16.png`, `components/resources/${scale}/chromium/favicon_product.png`]
        ];
        for (const [srcRel, dstRel] of logoPairs) {
            if (braveFiles.has(srcRel))
                destToSource.set(dstRel, srcRel);
        }
    }
    const omniboxPairs = [
        [`components/omnibox/browser/vector_icons/${branding}/product.icon`, 'components/omnibox/browser/vector_icons/product_old.icon'],
        [`components/omnibox/browser/vector_icons/${branding}/product.icon`, 'components/omnibox/browser/vector_icons/chrome_product.icon'],
        [
            `components/omnibox/browser/vector_icons/${branding}/product_chrome_refresh.icon`,
            'components/omnibox/browser/vector_icons/product_chrome_refresh_old.icon'
        ]
    ];
    for (const [srcRel, dstRel] of omniboxPairs) {
        if (braveFiles.has(srcRel))
            destToSource.set(dstRel, srcRel);
    }
    if (destToSource.size === 0)
        return null;
    const uniqueSources = [...new Set(destToSource.values())];
    const sourceBlobs = readFilesBatch(ctx, braveDir, braveSha, uniqueSources);
    const targets = [...destToSource.keys()].sort((left, right) => Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8')));
    const files = [];
    for (const targetPath of targets) {
        const sourcePath = destToSource.get(targetPath);
        if (sourcePath === undefined)
            continue;
        const bytes = sourceBlobs.get(sourcePath);
        if (bytes === undefined)
            continue;
        files.push({ targetPath, bytes, mode: '100644' });
    }
    if (files.length === 0)
        return null;
    return {
        id: 'brave/branding-l10n',
        subject: 'branding and l10n resources',
        files
    };
}
