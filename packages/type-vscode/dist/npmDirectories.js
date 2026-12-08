/** @scope spec://codkit/modules/vscode/PROP-005#VSCODE-ADVISORY-READERS */
// The npm/pnpm directory list of this distribution, read out of `build/npm/dirs.ts`.
//
// It is a TypeScript source, not data, so it is parsed rather than matched: the
// one static `dirs`/`npmDirs`/`npmDirectories` initializer (including the
// modular `workspaceMembers`/`separateRoots`/`separateRootMembers`/`distroRoots`
// composition introduced with pnpm workspaces) is evaluated statically, and any
// unrecognized dynamic expression is refused instead of half-read.
import { SyntaxKind, isArrayLiteralExpression, isArrowFunction, isAsExpression, isBinaryExpression, isCallExpression, isConditionalExpression, isElementAccessExpression, isExpression, isIdentifier, isNoSubstitutionTemplateLiteral, isObjectLiteralExpression, isParenthesizedExpression, isPropertyAccessExpression, isPropertyAssignment, isSatisfiesExpression, isSpreadElement, isStringLiteral, isVariableStatement } from 'typescript/unstable/ast';
import { createVirtualFileSystem } from 'typescript/unstable/fs';
import { API } from 'typescript/unstable/sync';
import { brokenArtifact } from '@codkit/type-api';
const SCAN_ROOT = '/codkit-dependency-advisory';
const SOURCE_PATH = `${SCAN_ROOT}/build/npm/dirs.ts`;
const RELEVANT_NAMES = new Set(['dirs', 'directories', 'npmDirs', 'npmDirectories']);
export function extractNpmDirectories(source) {
    const api = new API({ cwd: SCAN_ROOT, fs: createVirtualFileSystem({ [SOURCE_PATH]: source }) });
    try {
        const snapshot = api.updateSnapshot({ openFiles: [SOURCE_PATH] });
        try {
            const project = snapshot.getDefaultProjectForFile(SOURCE_PATH);
            const sourceFile = project?.program.getSourceFile(SOURCE_PATH);
            if (project === undefined || sourceFile === undefined) {
                throw broken('TypeScript did not return a source file');
            }
            const diagnostics = project.program.getSyntacticDiagnostics(SOURCE_PATH);
            if (diagnostics.length !== 0) {
                throw broken(`TypeScript syntax error: ${diagnostics[0]?.text ?? 'unknown diagnostic'}`);
            }
            return directoriesFromSource(sourceFile);
        }
        finally {
            snapshot.dispose();
        }
    }
    finally {
        api.close();
    }
}
function directoriesFromSource(sourceFile) {
    const consts = new Map();
    const bindings = [];
    const propertyBindings = [];
    for (const statement of sourceFile.statements) {
        if (!isVariableStatement(statement))
            continue;
        for (const declaration of statement.declarationList.declarations) {
            const initializer = declaration.initializer;
            if (initializer === undefined)
                continue;
            if (isIdentifier(declaration.name)) {
                consts.set(declaration.name.text, initializer);
                if (RELEVANT_NAMES.has(declaration.name.text)) {
                    bindings.push(initializer);
                }
                else if (isObjectLiteralExpression(initializer)) {
                    collectRelevantProperties(initializer, propertyBindings);
                }
            }
            else if (isObjectLiteralExpression(initializer)) {
                collectRelevantProperties(initializer, propertyBindings);
            }
        }
    }
    const candidates = bindings.length === 0 ? propertyBindings : bindings;
    if (candidates.length !== 1) {
        throw broken(`expected one npm directory initializer, found ${candidates.length}`);
    }
    const initializer = candidates[0];
    if (initializer === undefined)
        throw broken('npm directory initializer disappeared');
    const directories = [];
    collectStaticDirectories(initializer, { consts, locals: new Map(), visiting: new Set() }, directories);
    return directories;
}
function collectRelevantProperties(object, output) {
    for (const property of object.properties) {
        if (!isPropertyAssignment(property))
            continue;
        const name = staticPropertyName(property.name);
        if (name !== null && RELEVANT_NAMES.has(name)) {
            output.push(property.initializer);
        }
        else if (isObjectLiteralExpression(property.initializer)) {
            collectRelevantProperties(property.initializer, output);
        }
    }
}
function unwrapExpression(expression) {
    let current = expression;
    for (;;) {
        if (isParenthesizedExpression(current) || isAsExpression(current) || isSatisfiesExpression(current)) {
            current = current.expression;
            continue;
        }
        return current;
    }
}
function evalStringValue(expression, ctx) {
    const unwrapped = unwrapExpression(expression);
    if (isStringLiteral(unwrapped) || isNoSubstitutionTemplateLiteral(unwrapped)) {
        return unwrapped.text;
    }
    if (isIdentifier(unwrapped)) {
        return ctx.locals.get(unwrapped.text) ?? null;
    }
    return null;
}
function resolveObjectExpression(expression, ctx) {
    const unwrapped = unwrapExpression(expression);
    if (isObjectLiteralExpression(unwrapped))
        return unwrapped;
    if (isIdentifier(unwrapped) && !ctx.visiting.has(unwrapped.text)) {
        const bound = ctx.consts.get(unwrapped.text);
        if (bound !== undefined) {
            const nextVisiting = new Set(ctx.visiting);
            nextVisiting.add(unwrapped.text);
            return resolveObjectExpression(bound, { ...ctx, visiting: nextVisiting });
        }
    }
    return null;
}
function lookupRecordProperty(object, key) {
    for (const property of object.properties) {
        if (!isPropertyAssignment(property))
            continue;
        if (staticPropertyName(property.name) === key)
            return property.initializer;
    }
    return undefined;
}
function collectStaticDirectories(expression, ctx, output) {
    const unwrapped = unwrapExpression(expression);
    if (isStringLiteral(unwrapped) || isNoSubstitutionTemplateLiteral(unwrapped)) {
        output.push(unwrapped.text);
        return;
    }
    if (isIdentifier(unwrapped)) {
        const local = ctx.locals.get(unwrapped.text);
        if (local !== undefined) {
            output.push(local);
            return;
        }
        if (!ctx.visiting.has(unwrapped.text)) {
            const bound = ctx.consts.get(unwrapped.text);
            if (bound !== undefined) {
                const nextVisiting = new Set(ctx.visiting);
                nextVisiting.add(unwrapped.text);
                collectStaticDirectories(bound, { ...ctx, visiting: nextVisiting }, output);
                return;
            }
        }
        throw dynamic(unwrapped.getText());
    }
    if (isArrayLiteralExpression(unwrapped)) {
        for (const element of unwrapped.elements) {
            if (isSpreadElement(element)) {
                collectStaticDirectories(element.expression, ctx, output);
            }
            else {
                collectStaticDirectories(element, ctx, output);
            }
        }
        return;
    }
    if (isObjectLiteralExpression(unwrapped)) {
        for (const property of unwrapped.properties) {
            if (!isPropertyAssignment(property))
                throw dynamic(property.getText());
            collectStaticDirectories(property.initializer, ctx, output);
        }
        return;
    }
    if (isConditionalExpression(unwrapped) &&
        isCallExpression(unwrapped.condition) &&
        isIdentifier(unwrapped.condition.expression) &&
        unwrapped.condition.expression.text === 'existsSync') {
        // Upstream guards optional `.build/distro` folders with `existsSync(...) ? [...] : []`.
        // Evaluate the clean-checkout branch without touching the filesystem.
        collectStaticDirectories(unwrapped.whenFalse, ctx, output);
        return;
    }
    if (isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === SyntaxKind.QuestionQuestionToken) {
        const left = unwrapExpression(unwrapped.left);
        if (isElementAccessExpression(left)) {
            const record = resolveObjectExpression(left.expression, ctx);
            const key = evalStringValue(left.argumentExpression, ctx);
            if (record !== null && key !== null) {
                const found = lookupRecordProperty(record, key);
                collectStaticDirectories(found ?? unwrapped.right, ctx, output);
                return;
            }
        }
        throw dynamic(unwrapped.getText());
    }
    if (isElementAccessExpression(unwrapped)) {
        const record = resolveObjectExpression(unwrapped.expression, ctx);
        const key = evalStringValue(unwrapped.argumentExpression, ctx);
        if (record !== null && key !== null) {
            const found = lookupRecordProperty(record, key);
            if (found !== undefined) {
                collectStaticDirectories(found, ctx, output);
                return;
            }
        }
        throw dynamic(unwrapped.getText());
    }
    if (isCallExpression(unwrapped) &&
        isPropertyAccessExpression(unwrapped.expression) &&
        unwrapped.expression.name.text === 'flatMap' &&
        unwrapped.arguments.length === 1) {
        const callback = unwrapped.arguments[0];
        if (callback !== undefined && isArrowFunction(callback) && callback.parameters.length === 1 && isExpression(callback.body)) {
            const param = callback.parameters[0];
            if (param !== undefined && isIdentifier(param.name)) {
                const items = [];
                collectStaticDirectories(unwrapped.expression.expression, ctx, items);
                for (const item of items) {
                    const locals = new Map(ctx.locals);
                    locals.set(param.name.text, item);
                    collectStaticDirectories(callback.body, { ...ctx, locals }, output);
                }
                return;
            }
        }
    }
    throw dynamic(unwrapped.getText());
}
function staticPropertyName(name) {
    return isIdentifier(name) || isStringLiteral(name) ? name.text : null;
}
function dynamic(text) {
    return broken(`npm directory initializer is not fully static near ${JSON.stringify(text)}`);
}
function broken(problem) {
    return brokenArtifact(`cannot parse build/npm/dirs.ts: ${problem}`, 'keep one static dirs/npmDirs/npmDirectories initializer in the upstream source');
}
