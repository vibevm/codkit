/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-BRAND-IMAGES */
// Brand image set of Brave-on-Chromium browser distributions (capability `brand-images`).
//
// Covers both the underlying Chromium `chrome/app/theme/chromium/**` targets and
// Brave's own `<brave.dir>/app/theme/{brave,brave_origin}/**` targets (discovered
// cleanly via globs so both standard and Origin-branded trees work without noise).
import { STANDARD_IMAGE_CODECS } from '@codkit/type-api';
const WORDMARK_EXCLUDE = [
    'product_logo_name_22.png',
    'product_logo_name_22_white.png',
    'product_logo_name_48.png',
    'product_logo_white.png'
];
function chromiumBaseTargets() {
    return [
        {
            family: 'icon',
            path: 'chrome/app/theme/chromium/win/chromium.ico',
            glob: false,
            kind: 'ico',
            role: 'Windows: Chromium fallback executable icon'
        },
        {
            family: 'icon',
            path: 'chrome/app/theme/chromium/mac/app.icns',
            glob: false,
            kind: 'icns',
            role: 'macOS: Chromium fallback bundle icon'
        },
        {
            family: 'icon',
            path: 'chrome/app/theme/chromium/mac/Assets.xcassets/AppIcon.appiconset/appicon_*.png',
            glob: true,
            kind: 'png',
            role: 'macOS: Chromium Asset Catalog AppIcon sources'
        },
        {
            family: 'icon',
            path: 'chrome/app/theme/chromium/mac/Assets.xcassets/Icon.iconset/icon_*.png',
            glob: true,
            kind: 'png',
            role: 'macOS: Chromium Asset Catalog legacy iconset sources'
        },
        {
            family: 'icon',
            path: 'chrome/app/theme/chromium/linux/product_logo_*.png',
            glob: true,
            kind: 'png',
            role: 'Linux: Chromium fallback desktop entry icons'
        },
        {
            family: 'icon',
            path: 'chrome/app/theme/chromium/linux/product_logo_32.xpm',
            glob: false,
            kind: 'xpm',
            role: 'Linux: Chromium fallback XPM icon'
        },
        {
            family: 'icon',
            path: 'chrome/app/theme/chromium/product_logo_*.png',
            glob: true,
            kind: 'png',
            role: 'Cross-platform: Chromium fallback product logo bitmaps',
            exclude: ['product_logo_22_mono.png']
        },
        {
            family: 'icon',
            path: 'chrome/app/theme/chromium/product_logo.svg',
            glob: false,
            kind: 'svg',
            role: 'Cross-platform: Chromium fallback vector product logo'
        },
        {
            family: 'icon',
            path: 'chrome/app/theme/chromium/win/tiles/*.png',
            glob: true,
            kind: 'png',
            role: 'Windows: Chromium fallback Start-menu tile logos'
        },
        {
            family: 'icon',
            path: 'chrome/app/theme/default_100_percent/chromium/product_logo_*.png',
            glob: true,
            kind: 'png',
            role: 'UI 1x: Chromium fallback compact product logos',
            exclude: WORDMARK_EXCLUDE
        },
        {
            family: 'icon',
            path: 'chrome/app/theme/default_100_percent/chromium/linux/product_logo_*.png',
            glob: true,
            kind: 'png',
            role: 'Linux UI 1x: Chromium fallback compact product logos'
        },
        {
            family: 'icon',
            path: 'chrome/app/theme/default_200_percent/chromium/product_logo_*.png',
            glob: true,
            kind: 'png',
            role: 'UI 2x: Chromium fallback compact product logos',
            exclude: WORDMARK_EXCLUDE
        },
        {
            family: 'icon-mono',
            path: 'chrome/app/theme/chromium/product_logo_22_mono.png',
            glob: false,
            kind: 'png',
            role: 'Cross-platform: Chromium fallback monochrome 22px mark'
        },
        {
            family: 'wordmark',
            path: 'chrome/app/theme/default_100_percent/chromium/product_logo_name_*.png',
            glob: true,
            kind: 'png',
            role: 'UI 1x: Chromium fallback horizontal wordmark',
            artworkFromStem: { strip: 'product_logo_name_' }
        },
        {
            family: 'wordmark',
            path: 'chrome/app/theme/default_200_percent/chromium/product_logo_name_*.png',
            glob: true,
            kind: 'png',
            role: 'UI 2x: Chromium fallback horizontal wordmark',
            artworkFromStem: { strip: 'product_logo_name_' }
        },
        {
            family: 'filetype',
            path: 'chrome/app/theme/chromium/win/*.ico',
            glob: true,
            kind: 'ico',
            role: 'Windows: Chromium fallback document, PDF and incognito icons',
            artworkFromStem: { strip: '' },
            exclude: ['chromium.ico']
        }
    ];
}
function braveThemeTargets(braveDir, theme) {
    const label = theme === 'brave_origin' ? 'Brave Origin theme' : 'Brave theme';
    return [
        {
            family: 'icon',
            path: `${braveDir}/app/theme/${theme}/win/brave*.ico`,
            glob: true,
            kind: 'ico',
            role: `Windows (${label}): browser executable and channel icons`
        },
        {
            family: 'icon',
            path: `${braveDir}/app/theme/${theme}/win/tiles/*.png`,
            glob: true,
            kind: 'png',
            role: `Windows (${label}): Start-menu tile logos`
        },
        {
            family: 'icon',
            path: `${braveDir}/app/theme/${theme}/mac/app*.icns`,
            glob: true,
            kind: 'icns',
            role: `macOS (${label}): application bundle icons`
        },
        {
            family: 'icon',
            path: `${braveDir}/app/theme/${theme}/mac/Assets.xcassets/AppIcon.appiconset/appicon_*.png`,
            glob: true,
            kind: 'png',
            role: `macOS (${label}): Asset Catalog AppIcon sources`
        },
        {
            family: 'icon',
            path: `${braveDir}/app/theme/${theme}/linux/product_logo_*.png`,
            glob: true,
            kind: 'png',
            role: `Linux (${label}): desktop entry and package icons`
        },
        {
            family: 'icon',
            path: `${braveDir}/app/theme/${theme}/linux/product_logo_*.xpm`,
            glob: true,
            kind: 'xpm',
            role: `Linux (${label}): XPM window-manager icon`
        },
        {
            family: 'icon',
            path: `${braveDir}/app/theme/${theme}/product_logo_*.png`,
            glob: true,
            kind: 'png',
            role: `Cross-platform (${label}): primary product logo bitmaps`,
            exclude: ['product_logo_22_mono.png']
        },
        {
            family: 'icon',
            path: `${braveDir}/app/theme/${theme}/product_logo*.svg`,
            glob: true,
            kind: 'svg',
            role: `Cross-platform (${label}): vector product logo`
        },
        {
            family: 'icon-mono',
            path: `${braveDir}/app/theme/${theme}/product_logo_22_mono*.png`,
            glob: true,
            kind: 'png',
            role: `Cross-platform (${label}): monochrome 22px system-tray mark`
        },
        {
            family: 'icon',
            path: `${braveDir}/app/theme/default_100_percent/${theme}/product_logo_*.png`,
            glob: true,
            kind: 'png',
            role: `UI 1x (${label}): compact product logos`,
            exclude: WORDMARK_EXCLUDE
        },
        {
            family: 'icon',
            path: `${braveDir}/app/theme/default_100_percent/${theme}/linux/product_logo_*.png`,
            glob: true,
            kind: 'png',
            role: `Linux UI 1x (${label}): compact channel product logos`
        },
        {
            family: 'icon',
            path: `${braveDir}/app/theme/default_200_percent/${theme}/product_logo_*.png`,
            glob: true,
            kind: 'png',
            role: `UI 2x (${label}): compact HiDPI product logos`,
            exclude: WORDMARK_EXCLUDE
        },
        {
            family: 'icon',
            path: `${braveDir}/app/theme/default_200_percent/${theme}/linux/product_logo_*.png`,
            glob: true,
            kind: 'png',
            role: `Linux UI 2x (${label}): compact HiDPI channel product logos`
        },
        {
            family: 'wordmark',
            path: `${braveDir}/app/theme/default_100_percent/${theme}/product_logo_white*.png`,
            glob: true,
            kind: 'png',
            role: `UI 1x (${label}): dark-surface horizontal wordmark`,
            artworkFromStem: { strip: '' }
        },
        {
            family: 'wordmark',
            path: `${braveDir}/app/theme/default_200_percent/${theme}/product_logo_white*.png`,
            glob: true,
            kind: 'png',
            role: `UI 2x (${label}): dark-surface horizontal wordmark`,
            artworkFromStem: { strip: '' }
        },
        {
            family: 'wordmark',
            path: `${braveDir}/app/theme/default_100_percent/${theme}/product_logo_name_*.png`,
            glob: true,
            kind: 'png',
            role: `UI 1x (${label}): horizontal wordmark`,
            artworkFromStem: { strip: 'product_logo_name_' }
        },
        {
            family: 'wordmark',
            path: `${braveDir}/app/theme/default_200_percent/${theme}/product_logo_name_*.png`,
            glob: true,
            kind: 'png',
            role: `UI 2x (${label}): horizontal wordmark`,
            artworkFromStem: { strip: 'product_logo_name_' }
        }
    ];
}
export const codecs = STANDARD_IMAGE_CODECS;
export const familyNotes = [
    'icon: Chromium and Brave/Origin application icons in .ico, .icns, .png, .xpm and .svg (note: macOS Assets.car compiled asset catalogs must be rebuilt with actool on macOS)',
    'icon-mono: monochrome 22px mark for system trays and menu bars across Chromium and Brave themes',
    'wordmark: horizontal product wordmark variants (100% and 200% scale, light and dark surfaces)',
    'filetype: Windows shell icons for documents, PDFs, incognito windows and web apps'
];
function stagedComponentLogoTargets() {
    return [
        {
            family: 'wordmark',
            path: 'components/resources/default_100_percent/chromium/product_logo.png',
            glob: false,
            kind: 'png',
            role: 'UI 1x: about:version horizontal product wordmark',
            artworkFromStem: { strip: '' }
        },
        {
            family: 'wordmark',
            path: 'components/resources/default_200_percent/chromium/product_logo.png',
            glob: false,
            kind: 'png',
            role: 'UI 2x: about:version horizontal product wordmark',
            artworkFromStem: { strip: '' }
        },
        {
            family: 'wordmark',
            path: 'components/resources/default_100_percent/chromium/product_logo_white.png',
            glob: false,
            kind: 'png',
            role: 'UI 1x: dark-surface about:version horizontal product wordmark',
            artworkFromStem: { strip: '' }
        },
        {
            family: 'wordmark',
            path: 'components/resources/default_200_percent/chromium/product_logo_white.png',
            glob: false,
            kind: 'png',
            role: 'UI 2x: dark-surface about:version horizontal product wordmark',
            artworkFromStem: { strip: '' }
        },
        {
            family: 'icon',
            path: 'components/resources/default_100_percent/chromium/favicon_product.png',
            glob: false,
            kind: 'png',
            role: 'UI 1x: internal WebUI product favicon'
        },
        {
            family: 'icon',
            path: 'components/resources/default_200_percent/chromium/favicon_product.png',
            glob: false,
            kind: 'png',
            role: 'UI 2x: internal WebUI product favicon'
        },
        {
            family: 'icon',
            path: 'chrome/app/theme/default_100_percent/common/favicon_ntp.png',
            glob: false,
            kind: 'png',
            role: 'UI 1x: New Tab Page favicon'
        },
        {
            family: 'icon',
            path: 'chrome/app/theme/default_200_percent/common/favicon_ntp.png',
            glob: false,
            kind: 'png',
            role: 'UI 2x: New Tab Page favicon'
        },
        {
            family: 'icon',
            path: 'brave/components/resources/default_100_percent/favicon_ntp_dark.png',
            glob: false,
            kind: 'png',
            role: 'UI 1x: Brave themed New Tab Page dark favicon'
        },
        {
            family: 'icon',
            path: 'brave/components/resources/default_100_percent/favicon_ntp_light.png',
            glob: false,
            kind: 'png',
            role: 'UI 1x: Brave themed New Tab Page light favicon'
        },
        {
            family: 'icon',
            path: 'brave/components/resources/default_200_percent/favicon_ntp_dark.png',
            glob: false,
            kind: 'png',
            role: 'UI 2x: Brave themed New Tab Page dark favicon'
        },
        {
            family: 'icon',
            path: 'brave/components/resources/default_200_percent/favicon_ntp_light.png',
            glob: false,
            kind: 'png',
            role: 'UI 2x: Brave themed New Tab Page light favicon'
        },
        {
            family: 'icon',
            path: 'ui/webui/resources/images/chrome_logo_dark.svg',
            glob: false,
            kind: 'svg',
            role: 'WebUI: dark-mode product logo SVG'
        }
    ];
}
export function makeBrandImages(config) {
    const braveDir = config.brave.dir;
    return {
        targets: [
            ...chromiumBaseTargets(),
            ...braveThemeTargets(braveDir, 'brave'),
            ...braveThemeTargets(braveDir, 'brave_origin'),
            ...braveThemeTargets('chrome', 'brave'),
            ...braveThemeTargets('chrome', 'brave_origin'),
            ...stagedComponentLogoTargets()
        ],
        codecs,
        familyNotes
    };
}
