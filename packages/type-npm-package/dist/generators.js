/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-GENERATORS */
// Feature skeleton generator for an npm package patch set.
export function featureConstant(name) {
    const upper = name.replace(/[^A-Za-z0-9]+/gu, '_').toUpperCase();
    return `${upper.replace(/^_+|_+$/gu, '')}_FEATURE_ID`;
}
export function featureSkeleton(request) {
    const directory = `delta/own/${request.name}`;
    const constant = featureConstant(request.name);
    return {
        directory,
        modules: [
            {
                path: `${directory}/${request.name}.identifiers.ts`,
                text: `// Identifiers of the ${request.title} feature.\n\nexport const ${constant} = '${request.id}';\n`,
                role: 'identifiers'
            },
            {
                path: `${directory}/${request.name}.ts`,
                text: `// ${request.title}: own code mirrored into ${request.ownRoot}/ of the tree.\n\n` +
                    `import { ${constant} } from './${request.name}.identifiers.js';\n\n` +
                    `export function ${request.name}(): string {\n\treturn ${constant};\n}\n`,
                role: 'feature'
            },
            {
                path: `${directory}/test/${request.name}.test.ts`,
                text: `// Contract test of ${request.id}.\n\ndescribe('${request.id}', () => {\n\tit('is named', () => {});\n});\n`,
                role: 'test'
            }
        ],
        importLine: `import { ${request.name} } from './${request.name}/${request.name}.js';`,
        reminders: [`declare the contract test ${request.id} in contractTests of the unit that covers ${directory}`]
    };
}
export const generators = { featureSkeleton };
