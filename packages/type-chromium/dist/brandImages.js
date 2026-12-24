/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-BRAND-IMAGES */
// Brand image set of Chromium-family browser distributions (capability `brand-images`).
//
// Targets mirror the upstream `chrome/app/theme/chromium/**` and
// `chrome/app/theme/default_{100,200}_percent/chromium/**` layout; structure
// and frame sizes are always discovered from the pinned tree at runtime.
import { STANDARD_IMAGE_CODECS } from '@codkit/type-api';
const WORDMARK_EXCLUDE = ['product_logo_name_22.png', 'product_logo_name_22_white.png'];
export const targets = [
    {
        family: 'icon',
        path: 'chrome/app/theme/chromium/win/chromium.ico',
        glob: false,
        kind: 'ico',
        role: 'Windows: the browser executable icon shown in the taskbar, title bar, desktop shortcuts and shell registration'
    },
    {
        family: 'icon',
        path: 'chrome/app/theme/chromium/mac/app.icns',
        glob: false,
        kind: 'icns',
        role: 'macOS: the application bundle icon shown in the Dock, Finder, Launchpad and app switcher'
    },
    {
        family: 'icon',
        path: 'chrome/app/theme/chromium/mac/Assets.xcassets/AppIcon.appiconset/appicon_*.png',
        glob: true,
        kind: 'png',
        role: 'macOS: Asset Catalog AppIcon raster sources compiled into the macOS bundle icon'
    },
    {
        family: 'icon',
        path: 'chrome/app/theme/chromium/mac/Assets.xcassets/Icon.iconset/icon_*.png',
        glob: true,
        kind: 'png',
        role: 'macOS: Asset Catalog legacy iconset sources'
    },
    {
        family: 'icon',
        path: 'chrome/app/theme/chromium/linux/product_logo_*.png',
        glob: true,
        kind: 'png',
        role: 'Linux: desktop entry and package icons at standard freedesktop sizes'
    },
    {
        family: 'icon',
        path: 'chrome/app/theme/chromium/linux/product_logo_32.xpm',
        glob: false,
        kind: 'xpm',
        role: 'Linux: XPM icon used by legacy window managers and RPM desktop integration'
    },
    {
        family: 'icon',
        path: 'chrome/app/theme/chromium/product_logo_*.png',
        glob: true,
        kind: 'png',
        role: 'Cross-platform: primary browser product logos used in UI surfaces and installers',
        exclude: ['product_logo_22_mono.png']
    },
    {
        family: 'icon',
        path: 'chrome/app/theme/chromium/product_logo.svg',
        glob: false,
        kind: 'svg',
        role: 'Cross-platform: vector product logo rendered directly by scalable UI surfaces'
    },
    {
        family: 'icon',
        path: 'chrome/app/theme/chromium/win/tiles/*.png',
        glob: true,
        kind: 'png',
        role: 'Windows: Start-menu tile logos referenced by VisualElementsManifest.xml'
    },
    {
        family: 'icon',
        path: 'chrome/app/theme/default_100_percent/chromium/product_logo_*.png',
        glob: true,
        kind: 'png',
        role: 'UI 1x: compact product logo bitmaps for 100% DPI surfaces',
        exclude: WORDMARK_EXCLUDE
    },
    {
        family: 'icon',
        path: 'chrome/app/theme/default_100_percent/chromium/linux/product_logo_*.png',
        glob: true,
        kind: 'png',
        role: 'Linux UI 1x: compact product logo bitmaps for Linux desktop surfaces'
    },
    {
        family: 'icon',
        path: 'chrome/app/theme/default_200_percent/chromium/product_logo_*.png',
        glob: true,
        kind: 'png',
        role: 'UI 2x: compact product logo bitmaps for HiDPI (200%) surfaces',
        exclude: WORDMARK_EXCLUDE
    },
    {
        family: 'icon-mono',
        path: 'chrome/app/theme/chromium/product_logo_22_mono.png',
        glob: false,
        kind: 'png',
        role: 'Cross-platform: monochrome 22px product mark used in system trays and menu bars'
    },
    {
        family: 'wordmark',
        path: 'chrome/app/theme/default_100_percent/chromium/product_logo_name_*.png',
        glob: true,
        kind: 'png',
        role: 'UI 1x: horizontal product wordmark (light and dark surface variants)',
        artworkFromStem: { strip: 'product_logo_name_' }
    },
    {
        family: 'wordmark',
        path: 'chrome/app/theme/default_200_percent/chromium/product_logo_name_*.png',
        glob: true,
        kind: 'png',
        role: 'UI 2x: horizontal product wordmark at 200% DPI (light and dark surface variants)',
        artworkFromStem: { strip: 'product_logo_name_' }
    },
    {
        family: 'filetype',
        path: 'chrome/app/theme/chromium/win/*.ico',
        glob: true,
        kind: 'ico',
        role: 'Windows: document, PDF, incognito, app-list and isolated-app icons registered with the shell',
        artworkFromStem: { strip: '' },
        exclude: ['chromium.ico']
    }
];
export const familyNotes = [
    'icon: application icons in .ico, .icns, .png, .xpm and .svg, plus Windows tiles and macOS Asset Catalog sources (note: chrome/app/theme/chromium/mac/Assets.car is a compiled macOS asset catalog and must be rebuilt with actool on macOS when changing macOS 26+ icons)',
    'icon-mono: monochrome 22px mark for system trays and menu bars',
    'wordmark: horizontal product wordmark variants (100% and 200% scale, light and dark surfaces)',
    'filetype: Windows shell icons for documents, PDFs, incognito windows and web apps'
];
export const codecs = STANDARD_IMAGE_CODECS;
export const brandImages = { targets, codecs, familyNotes };
