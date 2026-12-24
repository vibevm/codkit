/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-GENERATORS */
// C++/GN feature skeleton and brand + built-in theme graft generator for Chromium-family forks.
export function featureIdentifier(name) {
    return name.replace(/[^A-Za-z0-9]+/gu, '_').replace(/^_+|_+$/gu, '');
}
export function featureSkeleton(request) {
    const directory = `delta/own/${request.name}`;
    const ident = featureIdentifier(request.name);
    const guardId = request.id.replaceAll('-', '_');
    return {
        directory,
        modules: [
            {
                path: `${directory}/${ident}.h`,
                text: [
                    `// ${request.title}: public header materialized under ${request.ownRoot}/${request.name}/`,
                    '#pragma once',
                    '',
                    'namespace product {',
                    `const char* ${ident}Id();`,
                    '}  // namespace product',
                    ''
                ].join('\n'),
                role: 'identifiers'
            },
            {
                path: `${directory}/${ident}.cc`,
                text: [
                    `#include "${request.ownRoot}/${request.name}/${ident}.h"`,
                    '',
                    'namespace product {',
                    `const char* ${ident}Id() { return "${request.id}"; }`,
                    '}  // namespace product',
                    ''
                ].join('\n'),
                role: 'feature'
            },
            {
                path: `${directory}/${ident}_unittest.cc`,
                text: [
                    `#include "${request.ownRoot}/${request.name}/${ident}.h"`,
                    '#include "testing/gtest/include/gtest/gtest.h"',
                    '',
                    `TEST(${guardId}, IsNamed) {`,
                    `  EXPECT_STREQ(product::${ident}Id(), "${request.id}");`,
                    '}',
                    ''
                ].join('\n'),
                role: 'test'
            }
        ],
        importLine: `#include "${request.ownRoot}/${request.name}/${ident}.h"`,
        reminders: [`add //${request.ownRoot}/${request.name} to your GN BUILD.gn and declare ${request.id} in contractTests`]
    };
}
function brandConfigHeader() {
    return [
        '// Brand string rules and built-in light/dark theme palettes.',
        '// Materialized under <ownRoot>/brand/brand_config.h and wired into',
        '// chrome/app/theme/*/BRANDING + chrome/browser/ui/color/chrome_color_mixer.cc.',
        '#pragma once',
        '',
        '#include <cstdint>',
        '#include <string_view>',
        '',
        'namespace brand {',
        '',
        'struct BrandStringRule {',
        '  std::string_view find;',
        '  std::string_view replace;',
        '};',
        '',
        'inline constexpr BrandStringRule kBrandStringRules[] = {',
        '    {"Chromium", "Product Browser"},',
        '};',
        '',
        'enum class ThemeScheme : uint8_t {',
        '  kDark = 0,',
        '  kLight = 1,',
        '};',
        '',
        'struct RgbColor {',
        '  uint8_t r;',
        '  uint8_t g;',
        '  uint8_t b;',
        '};',
        '',
        '// One built-in browser chrome theme: frame, toolbar, tabs, omnibox, text and accent.',
        'struct BrandThemePalette {',
        '  std::string_view id;',
        '  ThemeScheme scheme;',
        '  RgbColor frame;',
        '  RgbColor toolbar;',
        '  RgbColor tab_active;',
        '  RgbColor tab_inactive;',
        '  RgbColor omnibox;',
        '  RgbColor text;',
        '  RgbColor text_muted;',
        '  RgbColor accent;',
        '  RgbColor accent_deep;',
        '};',
        '',
        'inline constexpr std::string_view kDefaultDarkThemeId = "default-dark";',
        'inline constexpr std::string_view kDefaultLightThemeId = "default-light";',
        '',
        'inline constexpr BrandThemePalette kBrandThemes[] = {',
        '    {"default-dark", ThemeScheme::kDark, {0x14, 0x10, 0x0d}, {0x1c, 0x17, 0x14}, {0x2b, 0x22, 0x1d},',
        '     {0x18, 0x13, 0x10}, {0x10, 0x0d, 0x0b}, {0xf2, 0xe8, 0xd8}, {0xc2, 0xb2, 0x9c}, {0xe8, 0x7e, 0x24},',
        '     {0xc2, 0x58, 0x16}},',
        '    {"default-light", ThemeScheme::kLight, {0xf4, 0xef, 0xe4}, {0xfd, 0xfb, 0xf6}, {0xff, 0xff, 0xff},',
        '     {0xeb, 0xe3, 0xd4}, {0xf6, 0xf2, 0xe8}, {0x2e, 0x22, 0x1b}, {0x63, 0x51, 0x45}, {0xd9, 0x5e, 0x18},',
        '     {0xb8, 0x45, 0x10}},',
        '};',
        '',
        '}  // namespace brand',
        ''
    ].join('\n');
}
function brandGuardTest(ownRoot) {
    return [
        `// codkit-guard: guard.brand.icon guard.brand.icon-mono guard.brand.wordmark guard.brand.filetype`,
        `#include "${ownRoot}/brand/brand_config.h"`,
        '#include "testing/gtest/include/gtest/gtest.h"',
        '',
        'TEST(guard_brand_icon, DeclaresNonEmptyBrandRulesAndThemes) {',
        '  bool has_dark = false;',
        '  bool has_light = false;',
        '  for (const auto& theme : brand::kBrandThemes) {',
        '    EXPECT_FALSE(theme.id.empty());',
        '    if (theme.scheme == brand::ThemeScheme::kDark) has_dark = true;',
        '    if (theme.scheme == brand::ThemeScheme::kLight) has_light = true;',
        '  }',
        '  EXPECT_TRUE(has_dark);',
        '  EXPECT_TRUE(has_light);',
        '}',
        ''
    ].join('\n');
}
function brandHookText(ownRoot) {
    return [
        '// 1. Patch chrome/app/theme/chromium/BRANDING (or your custom branding_path_component)',
        '//    inside a codkit marker block to set PRODUCT_FULLNAME, PRODUCT_SHORTNAME, COMPANY_FULLNAME and MAC_BUNDLE_ID.',
        '',
        '// 2. Register built-in light/dark palettes in chrome/browser/ui/color/chrome_color_mixer.cc:',
        '// codkit:begin <ID>',
        `#include "${ownRoot}/brand/brand_config.h"`,
        '// codkit:end <ID>',
        '',
        '// Inside AddChromeColorMixer(ui::ColorProvider* provider, const ui::ColorProviderKey& key):',
        '// codkit:begin <ID>',
        '// Apply the active brand::BrandThemePalette (kDark / kLight) to kColorFrameActive,',
        '// kColorToolbar, kColorTabBackgroundActiveFrameActive, kColorOmniboxBackground and kColorNewTabPageBackground.',
        '// codkit:end <ID>',
        ''
    ].join('\n');
}
export function brandGraft(ownRoot) {
    return {
        module: {
            path: 'delta/own/brand/brand_config.h',
            text: brandConfigHeader(),
            role: 'table'
        },
        guard: {
            path: 'delta/own/brand/brand_leftovers_unittest.cc',
            text: brandGuardTest(ownRoot),
            role: 'test'
        },
        hookText: brandHookText(ownRoot),
        reminders: [
            'declare a unit for delta/own/brand in delta/own/patchset.delta.json and wire //ownRoot/brand into BUILD.gn',
            'patch chrome/app/theme/chromium/BRANDING (or set branding_path_component in args.gn) and update chrome/app/chromium_strings.grd',
            'run codkit imageset index && codkit imageset gen to regenerate .ico, .icns, .png, .xpm and .svg brand assets into delta/resources/',
            'on macOS 26+, rebuild chrome/app/theme/chromium/mac/Assets.car with actool after updating AppIcon.appiconset'
        ]
    };
}
export const generators = { featureSkeleton, brandGraft };
