/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-GENERATORS */
// C++/GN feature skeleton generator for Brave-on-Chromium forks.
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
                    'namespace vibevm {',
                    `const char* ${ident}Id();`,
                    '}  // namespace vibevm',
                    ''
                ].join('\n'),
                role: 'identifiers'
            },
            {
                path: `${directory}/${ident}.cc`,
                text: [
                    `#include "${request.ownRoot}/${request.name}/${ident}.h"`,
                    '',
                    'namespace vibevm {',
                    `const char* ${ident}Id() { return "${request.id}"; }`,
                    '}  // namespace vibevm',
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
                    `  EXPECT_STREQ(vibevm::${ident}Id(), "${request.id}");`,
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
export const generators = { featureSkeleton };
