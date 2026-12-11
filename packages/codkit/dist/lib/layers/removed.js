/** @scope spec://codkit/modules/codkit/PROP-005#root */
// removed-registry: delta/removed.json (PROP-005 sec. 10).
//
// Version 1 records removals already switched off by another layer. Version 2
// adds `kind: "directory"` and optional `materialize: true` for `file` and
// `directory` entries so the sync engine deterministically prunes declared
// upstream files or subtrees from the generated branch and work tree without
// maintaining per-file delete patches.
//
// A guard test is mandatory on every entry (##REMOVED-GUARD-MANDATORY): the
// failure mode of this layer is an upgrade quietly bringing the removed thing
// back, and nothing but a test that asserts its absence can see that happen.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ckError } from '../messages.js';
import { repoRelativePathProblem } from '../pathSafety.js';
export const REMOVED_SCHEMA_VERSION = 2;
/** The registry file, relative to the patchset root. */
export const REMOVED_PATH = 'delta/removed.json';
/** What kind of thing a v1 entry describes (##REMOVED-FORMAT). */
export const REMOVED_KINDS_V1 = ['file', 'dependency', 'registration', 'setting'];
/** What kind of thing a v2 entry describes, adding whole-directory pruning. */
export const REMOVED_KINDS = ['file', 'directory', 'dependency', 'registration', 'setting'];
const baseEntryFields = {
    id: z.string().min(1),
    target: z.string().min(1),
    how: z.string().min(1),
    owner: z.string().min(1),
    reason: z.string().min(1),
    link: z.string().min(1),
    pin: z.string().min(1),
    contractTests: z.array(z.string().min(1)).min(1)
};
const entryV1Schema = z.strictObject({
    ...baseEntryFields,
    kind: z.enum(REMOVED_KINDS_V1)
});
const entryV2Schema = z
    .strictObject({
    ...baseEntryFields,
    kind: z.enum(REMOVED_KINDS),
    materialize: z.boolean().optional()
})
    .superRefine((entry, ctx) => {
    if (entry.materialize === true && entry.kind !== 'file' && entry.kind !== 'directory') {
        ctx.addIssue({
            code: 'custom',
            path: ['materialize'],
            message: 'materialize is only supported for kind "file" or "directory"'
        });
    }
    if (entry.materialize === true || entry.kind === 'directory') {
        const normalized = entry.target.replace(/\/+$/u, '');
        const problem = normalized !== entry.target ? 'must not end with a trailing slash' : repoRelativePathProblem(entry.target);
        if (problem !== null) {
            ctx.addIssue({
                code: 'custom',
                path: ['target'],
                message: `must be a safe repository-relative path (${problem})`
            });
        }
    }
});
const registryV1Schema = z.strictObject({
    codkitRemoved: z.literal(1),
    entries: z.array(entryV1Schema)
});
const registryV2Schema = z.strictObject({
    codkitRemoved: z.literal(2),
    entries: z.array(entryV2Schema)
});
const registrySchema = z.discriminatedUnion('codkitRemoved', [registryV1Schema, registryV2Schema]);
const FIELD_EXPECTATION = {
    codkitRemoved: 'must be 1 or 2',
    entries: 'must be a list of removal entries',
    id: 'must be a non-empty artifact id',
    kind: `must be one of ${REMOVED_KINDS.join(', ')}`,
    target: 'must name the removed path, package, registration or setting',
    how: 'must say which layer switched it off',
    owner: 'must be a non-empty owner name',
    reason: 'must be a non-empty reason',
    link: 'must be an issue reference or the literal "none"',
    pin: 'must be "<tag>@<sha>" of the pin the entry was written against',
    contractTests: 'must be a non-empty list of contract test names (a guard test is mandatory for every removal)',
    materialize: 'must be a boolean (supported only on v2 file or directory entries)'
};
const HINT = 'see PROP-005 sec. 10 for the removed-registry format';
/**
 * Read delta/removed.json. A repository without the file has an empty registry,
 * which is the honest state of a delta that removes nothing.
 */
export function loadRemoved(patchesDir) {
    const absolute = join(patchesDir, ...REMOVED_PATH.split('/'));
    if (!existsSync(absolute)) {
        return { schemaVersion: 1, entries: [], present: false };
    }
    let raw;
    try {
        raw = JSON.parse(readFileSync(absolute, 'utf8'));
    }
    catch (error) {
        throw broken(`is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, 'the registry is plain JSON without comments');
    }
    const parsed = parseRemoved(raw);
    return { schemaVersion: parsed.schemaVersion, entries: parsed.entries, present: true };
}
/** Validate a decoded registry document. Exposed so tests need no file. */
export function parseRemoved(raw) {
    const parsed = registrySchema.safeParse(raw);
    if (!parsed.success) {
        throw schemaError(parsed.error.issues, raw);
    }
    return { schemaVersion: parsed.data.codkitRemoved, entries: parsed.data.entries };
}
/** Entries whose target file or directory subtree is actively pruned by the sync engine. */
export function materializedRemovals(entries) {
    return entries
        .filter((entry) => entry.materialize === true && (entry.kind === 'file' || entry.kind === 'directory'))
        .sort((left, right) => Buffer.from(left.target, 'utf8').compare(Buffer.from(right.target, 'utf8')));
}
/** Whether a materialized removal entry covers `path` (POSIX relative path). */
export function isRemovedTargetMatch(entry, path) {
    if (entry.materialize !== true)
        return false;
    if (entry.kind === 'directory') {
        return path === entry.target || path.startsWith(`${entry.target}/`);
    }
    if (entry.kind === 'file') {
        return path === entry.target;
    }
    return false;
}
/** Whether any materialized removal entry covers `path`. */
export function matchesMaterializedRemoval(entries, path) {
    return entries.some((entry) => isRemovedTargetMatch(entry, path));
}
/** Expand materialized removal entries against a set of file paths in a Git tree (UTF-8 sorted). */
export function expandRemovedTargets(entries, filePaths) {
    const active = materializedRemovals(entries);
    if (active.length === 0)
        return [];
    const matched = [];
    for (const path of filePaths) {
        if (active.some((entry) => isRemovedTargetMatch(entry, path))) {
            matched.push(path);
        }
    }
    return matched.sort((left, right) => Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8')));
}
/** Canonical registry bytes: schema key order, two spaces, exactly one final LF. */
export function serializeRemoved(registry) {
    const version = registry.schemaVersion ?? (registry.entries.some((entry) => entry.kind === 'directory' || entry.materialize !== undefined) ? 2 : 1);
    const entries = registry.entries.map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        target: entry.target,
        how: entry.how,
        owner: entry.owner,
        reason: entry.reason,
        link: entry.link,
        pin: entry.pin,
        contractTests: [...entry.contractTests],
        ...(version === 2 && entry.materialize !== undefined ? { materialize: entry.materialize } : {})
    }));
    return `${JSON.stringify({ codkitRemoved: version, entries }, null, 2)}\n`;
}
function schemaError(issues, raw) {
    const issue = issues[0];
    if (issue === undefined) {
        return broken('failed validation', HINT);
    }
    const label = renderIssuePath(issue.path);
    const field = String(issue.path[issue.path.length - 1] ?? '');
    const expectation = issue.message.includes('materialize is only supported') || issue.message.includes('safe repository-relative path')
        ? issue.message
        : (FIELD_EXPECTATION[field] ?? issue.message);
    return broken(label === ''
        ? `${expectation}, got ${renderGot(rawValueAtPath(raw, issue.path))}`
        : `${label} ${expectation}, got ${renderGot(rawValueAtPath(raw, issue.path))}`, HINT);
}
function renderGot(actual) {
    return actual === undefined ? 'nothing' : renderValue(actual);
}
function renderIssuePath(path) {
    let out = '';
    for (const segment of path) {
        if (typeof segment === 'number') {
            out += `[${segment}]`;
            continue;
        }
        out = out === '' ? String(segment) : `${out}.${String(segment)}`;
    }
    return out;
}
function renderValue(value) {
    const text = JSON.stringify(value) ?? String(value);
    return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}
function rawValueAtPath(raw, path) {
    let current = raw;
    for (const segment of path) {
        if (current === null || typeof current !== 'object') {
            return undefined;
        }
        current = current[String(segment)];
    }
    return current;
}
function broken(message, hint) {
    return ckError('ARTIFACT-BROKEN', message, hint, REMOVED_PATH);
}
