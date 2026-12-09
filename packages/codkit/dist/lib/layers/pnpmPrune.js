/** @scope spec://codkit/modules/codkit/PROP-005#OVERLAY-NON-PRODUCT-TARGETS */
// Guarded pnpm v9 lockfile operations (YAML multi-document parse/serialize,
// multi-importer reachability pruning, dependency-free direct updates, and
// manifest/lockfile pair validation).
import { parseAllDocuments, stringify } from 'yaml';
import { ckError } from '../messages.js';
const IMPORTER_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const SNAPSHOT_SECTIONS = ['dependencies', 'optionalDependencies'];
const FORBIDDEN_PACKAGE_DEPS = ['dependencies', 'optionalDependencies', 'peerDependencies'];
function isJsonObject(value) {
    return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value);
}
function asJsonObject(value, label) {
    if (!isJsonObject(value)) {
        throw ckError('OVERLAY-SCHEMA', `${label} must be an object in a pnpm v9 lockfile`);
    }
    return value;
}
function toJsonLike(value, label) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean')
        return value;
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw ckError('ARTIFACT-BROKEN', `${label} contains a non-finite YAML number`);
        }
        return value;
    }
    if (Array.isArray(value)) {
        return value.map((item, index) => toJsonLike(item, `${label}[${index}]`));
    }
    if (typeof value === 'object') {
        const out = {};
        for (const [key, entry] of Object.entries(value)) {
            if (entry !== undefined)
                out[key] = toJsonLike(entry, `${label}.${key}`);
        }
        return out;
    }
    throw ckError('ARTIFACT-BROKEN', `${label} contains an unsupported YAML value`);
}
/**
 * Parse a single- or two-document YAML overlay target (##OVERLAY-YAML-TARGET).
 * When a pnpm v9 lockfile carries a leading `packageManagerDependencies`
 * document separated by `---`, that prefix is preserved verbatim.
 */
export function parseYamlOverlayDocument(text, target) {
    const docs = parseAllDocuments(text);
    if (docs.length === 0 || docs.length > 2) {
        throw ckError('ARTIFACT-BROKEN', `the overlay target ${target} must contain 1 or 2 YAML documents, got ${docs.length}`, 'a pnpm v9 lockfile has one lockfile document, optionally preceded by a packageManagerDependencies document');
    }
    for (const doc of docs) {
        if (doc.errors.length > 0) {
            throw ckError('ARTIFACT-BROKEN', `the overlay target ${target} is not readable YAML at the pin: ${doc.errors[0]?.message ?? 'parse error'}`, 'the config-overlay layer parses and serializes its target; fix or replace an invalid YAML target');
        }
    }
    const mainIndex = docs.length - 1;
    const mainDoc = docs[mainIndex];
    if (mainDoc === undefined) {
        throw ckError('ARTIFACT-BROKEN', `the overlay target ${target} has no YAML document`);
    }
    let prefix = '';
    if (mainIndex === 1) {
        const start = mainDoc.range?.[0];
        if (start === undefined || start < 0) {
            throw ckError('ARTIFACT-BROKEN', `the overlay target ${target} has an unreadable multi-document boundary`);
        }
        prefix = text.slice(0, start);
        if (prefix.length > 0 && !prefix.endsWith('\n'))
            prefix = `${prefix}\n`;
    }
    const raw = mainDoc.toJSON();
    if (!isJsonObject(raw)) {
        throw ckError('ARTIFACT-BROKEN', `the overlay target ${target} is not a YAML mapping at the pin`, 'operation paths are object keys, so the target has to be a mapping');
    }
    const converted = toJsonLike(raw, target);
    if (!isJsonObject(converted)) {
        throw ckError('ARTIFACT-BROKEN', `the overlay target ${target} is not a YAML mapping at the pin`);
    }
    return { prefix, document: converted };
}
/** Deterministic YAML serialization preserving any multi-document prefix. */
export function serializeYamlOverlayDocument(prefix, document) {
    const body = stringify(document, { lineWidth: 0, singleQuote: true });
    const normalizedBody = body.endsWith('\n') ? body : `${body}\n`;
    return prefix.length > 0 ? `${prefix}---\n${normalizedBody}` : normalizedBody;
}
/** Validate `{ specifier, version }` expected at a pnpm importer dependency path. */
export function isPnpmExpectation(value) {
    if (!isJsonObject(value))
        return false;
    const keys = Object.keys(value);
    return (keys.length === 2 &&
        typeof value['specifier'] === 'string' &&
        value['specifier'].length > 0 &&
        typeof value['version'] === 'string' &&
        value['version'].length > 0);
}
/** Validate a dependency-free `pnpm-update` payload `{ specifier, version, package }`. */
export function isPnpmUpdateValue(value) {
    if (!isJsonObject(value))
        return false;
    const keys = Object.keys(value);
    if (keys.length !== 3)
        return false;
    const specifier = value['specifier'];
    const version = value['version'];
    const pkg = value['package'];
    if (typeof specifier !== 'string' || specifier.length === 0)
        return false;
    if (typeof version !== 'string' || version.length === 0)
        return false;
    if (!isJsonObject(pkg))
        return false;
    const resolution = pkg['resolution'];
    if (!isJsonObject(resolution) || typeof resolution['integrity'] !== 'string' || resolution['integrity'].length === 0) {
        return false;
    }
    if (FORBIDDEN_PACKAGE_DEPS.some((key) => pkg[key] !== undefined))
        return false;
    return true;
}
const PNPM_ADD_ALLOWED_KEYS = new Set(['specifier', 'version', 'packages', 'snapshots']);
/** True when a pnpm resolved version matches an exact manifest specifier (optionally peer-suffixed). */
export function pnpmAddVersionMatches(specifier, version) {
    return specifier.length > 0 && (version === specifier || version.startsWith(`${specifier}(`));
}
/** Validate a `pnpm-add` payload `{ specifier, version, packages?, snapshots? }`. */
export function isPnpmAddValue(value) {
    if (!isJsonObject(value))
        return false;
    for (const key of Object.keys(value)) {
        if (!PNPM_ADD_ALLOWED_KEYS.has(key))
            return false;
    }
    const specifier = value['specifier'];
    const version = value['version'];
    if (typeof specifier !== 'string' || specifier.length === 0)
        return false;
    if (typeof version !== 'string' || version.length === 0)
        return false;
    if (value['packages'] !== undefined) {
        if (!isJsonObject(value['packages']))
            return false;
        for (const [pkgKey, rawPkg] of Object.entries(value['packages'])) {
            if (pkgKey.length === 0 || !isJsonObject(rawPkg))
                return false;
            const resolution = rawPkg['resolution'];
            if (!isJsonObject(resolution) || typeof resolution['integrity'] !== 'string' || resolution['integrity'].length === 0) {
                return false;
            }
        }
    }
    if (value['snapshots'] !== undefined) {
        if (!isJsonObject(value['snapshots']))
            return false;
        for (const [snapKey, rawSnap] of Object.entries(value['snapshots'])) {
            if (snapKey.length === 0 || !isJsonObject(rawSnap))
                return false;
            for (const sec of SNAPSHOT_SECTIONS) {
                const deps = rawSnap[sec];
                if (deps === undefined)
                    continue;
                if (!isJsonObject(deps))
                    return false;
                for (const [depName, depVer] of Object.entries(deps)) {
                    if (depName.length === 0 || typeof depVer !== 'string' || depVer.length === 0)
                        return false;
                }
            }
        }
    }
    return true;
}
/** True when a promotion-mode `pnpm-add` (without inline snapshots) can resolve its snapshot at the pin. */
export function hasPnpmAddPinSnapshot(lock, path, value) {
    if (!isPnpmAddValue(value) || value.snapshots !== undefined)
        return true;
    const name = path[3];
    if (name === undefined || name === '' || !isJsonObject(lock['snapshots']))
        return false;
    return findSnapshotKey(lock['snapshots'], name, value.version) !== null;
}
function assertPnpmV9(lock, opName) {
    const version = lock['lockfileVersion'];
    if (version !== '9.0' && version !== 9) {
        throw ckError('OVERLAY-SCHEMA', `${opName} supports pnpm lockfileVersion 9.0 only`);
    }
}
function parsePnpmPath(path, opName) {
    const [importersKey, importer, section, name] = path;
    const matchedSection = IMPORTER_SECTIONS.find((candidate) => candidate === section);
    if (path.length !== 4 ||
        importersKey !== 'importers' ||
        importer === undefined ||
        importer === '' ||
        matchedSection === undefined ||
        name === undefined ||
        name === '') {
        throw ckError('OVERLAY-SCHEMA', `${opName} path must be ["importers", "<importer>", "<dependency section>", "<package name>"]`);
    }
    return { importer, section: matchedSection, name };
}
function isLocalWithoutSnapshot(version) {
    return version.startsWith('link:') || version.startsWith('workspace:') || version.startsWith('file:');
}
function findSnapshotKey(snapshots, name, version) {
    const direct = `${name}@${version}`;
    if (Object.prototype.hasOwnProperty.call(snapshots, direct))
        return direct;
    if (Object.prototype.hasOwnProperty.call(snapshots, version))
        return version;
    return null;
}
function resolveSnapshotKey(snapshots, name, version, context) {
    const found = findSnapshotKey(snapshots, name, version);
    if (found !== null)
        return found;
    throw ckError('OVERLAY-SCHEMA', `${context}: cannot resolve pnpm snapshot for ${name}@${version}`);
}
function packageKeyOfSnapshot(packages, snapshotKey) {
    const paren = snapshotKey.indexOf('(');
    const stripped = paren >= 0 ? snapshotKey.slice(0, paren) : snapshotKey;
    if (Object.prototype.hasOwnProperty.call(packages, stripped))
        return stripped;
    if (Object.prototype.hasOwnProperty.call(packages, snapshotKey))
        return snapshotKey;
    throw ckError('OVERLAY-SCHEMA', `cannot resolve pnpm package entry for snapshot ${snapshotKey}`);
}
function reachablePnpmEntries(importers, snapshots, packages) {
    const reachedSnapshots = new Set();
    const reachedPackages = new Set();
    const pending = [];
    const enqueue = (name, version, context) => {
        // Check snapshots before skipping local specifiers: `file:` directory
        // overrides (e.g. local package mocks) do carry snapshot/package entries
        // in pnpm v9 lockfiles and must be traversed when present.
        const snapshotKey = findSnapshotKey(snapshots, name, version);
        if (snapshotKey === null) {
            if (isLocalWithoutSnapshot(version))
                return;
            throw ckError('OVERLAY-SCHEMA', `${context}: cannot resolve pnpm snapshot for ${name}@${version}`);
        }
        if (!reachedSnapshots.has(snapshotKey)) {
            reachedSnapshots.add(snapshotKey);
            pending.push(snapshotKey);
        }
    };
    for (const [importerName, rawImporter] of Object.entries(importers)) {
        const importer = asJsonObject(rawImporter, `importers[${JSON.stringify(importerName)}]`);
        for (const section of IMPORTER_SECTIONS) {
            const rawSection = importer[section];
            if (rawSection === undefined)
                continue;
            const sectionObj = asJsonObject(rawSection, `importers[${JSON.stringify(importerName)}].${section}`);
            for (const [depName, rawDep] of Object.entries(sectionObj)) {
                const dep = asJsonObject(rawDep, `importers[${JSON.stringify(importerName)}].${section}[${JSON.stringify(depName)}]`);
                const version = dep['version'];
                if (typeof version !== 'string' || version.length === 0) {
                    throw ckError('OVERLAY-SCHEMA', `importers[${JSON.stringify(importerName)}].${section}[${JSON.stringify(depName)}].version must be a string`);
                }
                enqueue(depName, version, `importers[${JSON.stringify(importerName)}].${section}`);
            }
        }
    }
    while (pending.length > 0) {
        const snapshotKey = pending.pop();
        if (snapshotKey === undefined)
            continue;
        const pkgKey = packageKeyOfSnapshot(packages, snapshotKey);
        reachedPackages.add(pkgKey);
        const rawSnapshot = snapshots[snapshotKey];
        if (rawSnapshot === undefined || rawSnapshot === null)
            continue;
        const snapshot = asJsonObject(rawSnapshot, `snapshots[${JSON.stringify(snapshotKey)}]`);
        for (const section of SNAPSHOT_SECTIONS) {
            const rawDeps = snapshot[section];
            if (rawDeps === undefined)
                continue;
            const deps = asJsonObject(rawDeps, `snapshots[${JSON.stringify(snapshotKey)}].${section}`);
            for (const [childName, childVersion] of Object.entries(deps)) {
                if (typeof childVersion !== 'string' || childVersion.length === 0) {
                    throw ckError('OVERLAY-SCHEMA', `snapshots[${JSON.stringify(snapshotKey)}].${section}[${JSON.stringify(childName)}] must be a string`);
                }
                enqueue(childName, childVersion, `snapshots[${JSON.stringify(snapshotKey)}].${section}`);
            }
        }
    }
    return { snapshots: reachedSnapshots, packages: reachedPackages };
}
function cloneJsonLike(value) {
    if (value === null || typeof value !== 'object')
        return value;
    if (Array.isArray(value))
        return value.map(cloneJsonLike);
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
        out[key] = cloneJsonLike(entry);
    }
    return out;
}
function cloneJsonObject(value) {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
        out[key] = cloneJsonLike(entry);
    }
    return out;
}
function insertSortedKey(record, key, value) {
    const entries = Object.entries(record).filter(([existing]) => existing !== key);
    entries.push([key, value]);
    entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    const sorted = {};
    for (const [entryKey, entryValue] of entries) {
        sorted[entryKey] = entryValue;
    }
    return sorted;
}
/** Remove one direct importer dependency and prune only snapshots/packages it alone kept alive. */
export function prunePnpmDependency(lock, path) {
    assertPnpmV9(lock, 'pnpm-prune');
    const { importer, section, name } = parsePnpmPath(path, 'pnpm-prune');
    const importers = asJsonObject(lock['importers'], 'importers');
    const importerObj = asJsonObject(importers[importer], `importers[${JSON.stringify(importer)}]`);
    const sectionObj = asJsonObject(importerObj[section], `importers[${JSON.stringify(importer)}].${section}`);
    if (!Object.prototype.hasOwnProperty.call(sectionObj, name)) {
        throw ckError('OVERLAY-SCHEMA', `pnpm-prune cannot remove absent direct dependency ${importer}:${section}.${name}`);
    }
    const snapshots = lock['snapshots'] === undefined ? {} : asJsonObject(lock['snapshots'], 'snapshots');
    const packages = lock['packages'] === undefined ? {} : asJsonObject(lock['packages'], 'packages');
    const before = reachablePnpmEntries(importers, snapshots, packages);
    delete sectionObj[name];
    if (Object.keys(sectionObj).length === 0) {
        delete importerObj[section];
    }
    const after = reachablePnpmEntries(importers, snapshots, packages);
    for (const snapshotKey of before.snapshots) {
        if (!after.snapshots.has(snapshotKey))
            delete snapshots[snapshotKey];
    }
    for (const packageKey of before.packages) {
        if (!after.packages.has(packageKey))
            delete packages[packageKey];
    }
}
/** Remove an entire non-root workspace importer and prune only snapshots/packages it alone kept alive. */
export function prunePnpmImporter(lock, path) {
    assertPnpmV9(lock, 'pnpm-prune-importer');
    const [importersKey, importer] = path;
    if (path.length !== 2 || importersKey !== 'importers' || importer === undefined || importer === '' || importer === '.') {
        throw ckError('OVERLAY-SCHEMA', 'pnpm-prune-importer path must be ["importers", "<non-root importer>"]');
    }
    const importers = asJsonObject(lock['importers'], 'importers');
    if (!Object.prototype.hasOwnProperty.call(importers, importer)) {
        throw ckError('OVERLAY-SCHEMA', `pnpm-prune-importer cannot remove absent importer ${JSON.stringify(importer)}`);
    }
    const snapshots = lock['snapshots'] === undefined ? {} : asJsonObject(lock['snapshots'], 'snapshots');
    const packages = lock['packages'] === undefined ? {} : asJsonObject(lock['packages'], 'packages');
    const before = reachablePnpmEntries(importers, snapshots, packages);
    delete importers[importer];
    const after = reachablePnpmEntries(importers, snapshots, packages);
    for (const snapshotKey of before.snapshots) {
        if (!after.snapshots.has(snapshotKey))
            delete snapshots[snapshotKey];
    }
    for (const packageKey of before.packages) {
        if (!after.packages.has(packageKey))
            delete packages[packageKey];
    }
}
/** Replace one dependency-free direct importer dependency, adding new entries and GC-ing orphaned old ones. */
export function updatePnpmDependency(lock, path, value) {
    assertPnpmV9(lock, 'pnpm-update');
    const { importer, section, name } = parsePnpmPath(path, 'pnpm-update');
    if (!isPnpmUpdateValue(value)) {
        throw ckError('OVERLAY-SCHEMA', `pnpm-update value for ${importer}:${section}.${name} must be {specifier, version, package} with integrity and no dependency edges`);
    }
    const importers = asJsonObject(lock['importers'], 'importers');
    const importerObj = asJsonObject(importers[importer], `importers[${JSON.stringify(importer)}]`);
    const sectionObj = asJsonObject(importerObj[section], `importers[${JSON.stringify(importer)}].${section}`);
    const existing = asJsonObject(sectionObj[name], `importers[${JSON.stringify(importer)}].${section}[${JSON.stringify(name)}]`);
    const oldVersion = existing['version'];
    if (typeof oldVersion !== 'string' || oldVersion.length === 0) {
        throw ckError('OVERLAY-SCHEMA', `pnpm-update cannot read current version for ${importer}:${section}.${name}`);
    }
    const snapshots = lock['snapshots'] === undefined ? {} : asJsonObject(lock['snapshots'], 'snapshots');
    const packages = lock['packages'] === undefined ? {} : asJsonObject(lock['packages'], 'packages');
    const oldSnapshotKey = resolveSnapshotKey(snapshots, name, oldVersion, `pnpm-update ${importer}:${section}.${name}`);
    const oldSnapshot = snapshots[oldSnapshotKey];
    if (isJsonObject(oldSnapshot)) {
        for (const forbidden of FORBIDDEN_PACKAGE_DEPS) {
            if (oldSnapshot[forbidden] !== undefined) {
                throw ckError('OVERLAY-SCHEMA', `pnpm-update refuses ${name}@${oldVersion} because its snapshot has ${forbidden}; replacing metadata alone would leave a stale graph`);
            }
        }
    }
    const oldPkgKey = packageKeyOfSnapshot(packages, oldSnapshotKey);
    const oldPkg = packages[oldPkgKey];
    if (isJsonObject(oldPkg)) {
        for (const forbidden of FORBIDDEN_PACKAGE_DEPS) {
            if (oldPkg[forbidden] !== undefined) {
                throw ckError('OVERLAY-SCHEMA', `pnpm-update refuses ${name}@${oldVersion} because its package entry has ${forbidden}; replacing metadata alone would leave a stale graph`);
            }
        }
    }
    const before = reachablePnpmEntries(importers, snapshots, packages);
    sectionObj[name] = { specifier: value.specifier, version: value.version };
    const newKey = `${name}@${value.version}`;
    const clonedPkg = cloneJsonObject(value.package);
    const updatedPackages = insertSortedKey(packages, newKey, clonedPkg);
    const updatedSnapshots = insertSortedKey(snapshots, newKey, {});
    lock['packages'] = updatedPackages;
    lock['snapshots'] = updatedSnapshots;
    const after = reachablePnpmEntries(importers, updatedSnapshots, updatedPackages);
    for (const snapshotKey of before.snapshots) {
        if (!after.snapshots.has(snapshotKey))
            delete updatedSnapshots[snapshotKey];
    }
    for (const packageKey of before.packages) {
        if (!after.packages.has(packageKey))
            delete updatedPackages[packageKey];
    }
}
function jsonDeepEqual(left, right) {
    if (left === right)
        return true;
    if (left === undefined || right === undefined || left === null || right === null)
        return false;
    if (Array.isArray(left) || Array.isArray(right)) {
        return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((v, i) => jsonDeepEqual(v, right[i]));
    }
    if (typeof left === 'object' && typeof right === 'object') {
        const leftKeys = Object.keys(left);
        const rightKeys = Object.keys(right);
        return (leftKeys.length === rightKeys.length &&
            leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && jsonDeepEqual(left[key], right[key])));
    }
    return false;
}
function mergeNewEntries(target, incoming, kind) {
    let merged = target;
    const added = [];
    if (incoming === undefined)
        return { merged, added };
    for (const [key, entry] of Object.entries(incoming)) {
        if (Object.prototype.hasOwnProperty.call(merged, key)) {
            if (!jsonDeepEqual(merged[key], entry)) {
                throw ckError('OVERLAY-SCHEMA', `pnpm-add refuses to overwrite existing ${kind} entry ${key} with differing metadata`);
            }
        }
        else {
            merged = insertSortedKey(merged, key, cloneJsonObject(entry));
            added.push(key);
        }
    }
    return { merged, added };
}
/** Add one absent direct dependency to a pnpm v9 importer (promotion or explicit closure) and verify complete transitive reachability. */
export function addPnpmDependency(lock, path, value) {
    assertPnpmV9(lock, 'pnpm-add');
    const { importer, section, name } = parsePnpmPath(path, 'pnpm-add');
    if (!isPnpmAddValue(value) || !pnpmAddVersionMatches(value.specifier, value.version)) {
        throw ckError('OVERLAY-SCHEMA', `pnpm-add value for ${importer}:${section}.${name} must be {specifier, version, packages?, snapshots?} with matching exact version`);
    }
    const importers = asJsonObject(lock['importers'], 'importers');
    const importerObj = asJsonObject(importers[importer], `importers[${JSON.stringify(importer)}]`);
    const existingSection = importerObj[section] === undefined ? {} : asJsonObject(importerObj[section], `importers[${JSON.stringify(importer)}].${section}`);
    if (Object.prototype.hasOwnProperty.call(existingSection, name)) {
        throw ckError('OVERLAY-SCHEMA', `pnpm-add cannot overwrite existing direct dependency ${importer}:${section}.${name}`);
    }
    const pkgMerge = mergeNewEntries(lock['packages'] === undefined ? {} : asJsonObject(lock['packages'], 'packages'), value.packages, 'package');
    const snapMerge = mergeNewEntries(lock['snapshots'] === undefined ? {} : asJsonObject(lock['snapshots'], 'snapshots'), value.snapshots, 'snapshot');
    const packages = pkgMerge.merged;
    const snapshots = snapMerge.merged;
    const addedPackages = pkgMerge.added;
    const addedSnapshots = snapMerge.added;
    // Verify complete transitive reachability starting from the newly added root dependency.
    const rootSnapshotKey = resolveSnapshotKey(snapshots, name, value.version, `pnpm-add ${importer}:${section}.${name}`);
    const reachedSnapshots = new Set([rootSnapshotKey]);
    const reachedPackages = new Set();
    const pending = [rootSnapshotKey];
    while (pending.length > 0) {
        const snapKey = pending.pop();
        if (snapKey === undefined)
            continue;
        reachedPackages.add(packageKeyOfSnapshot(packages, snapKey));
        const rawSnap = snapshots[snapKey];
        if (rawSnap === undefined || rawSnap === null)
            continue;
        const snap = asJsonObject(rawSnap, `snapshots[${JSON.stringify(snapKey)}]`);
        for (const depSec of SNAPSHOT_SECTIONS) {
            const rawDeps = snap[depSec];
            if (rawDeps === undefined)
                continue;
            const deps = asJsonObject(rawDeps, `snapshots[${JSON.stringify(snapKey)}].${depSec}`);
            for (const [childName, childVersion] of Object.entries(deps)) {
                if (typeof childVersion !== 'string' || childVersion.length === 0) {
                    throw ckError('OVERLAY-SCHEMA', `snapshots[${JSON.stringify(snapKey)}].${depSec}[${JSON.stringify(childName)}] must be a string`);
                }
                const childSnapKey = findSnapshotKey(snapshots, childName, childVersion);
                if (childSnapKey === null) {
                    if (isLocalWithoutSnapshot(childVersion))
                        continue;
                    throw ckError('OVERLAY-SCHEMA', `pnpm-add ${importer}:${section}.${name}: missing transitive snapshot for ${childName}@${childVersion}`);
                }
                if (!reachedSnapshots.has(childSnapKey)) {
                    reachedSnapshots.add(childSnapKey);
                    pending.push(childSnapKey);
                }
            }
        }
    }
    for (const pkgKey of addedPackages) {
        if (!reachedPackages.has(pkgKey)) {
            throw ckError('OVERLAY-SCHEMA', `pnpm-add ${importer}:${section}.${name}: unused package entry ${pkgKey} is not reachable from ${name}@${value.version}`);
        }
    }
    for (const snapKey of addedSnapshots) {
        if (!reachedSnapshots.has(snapKey)) {
            throw ckError('OVERLAY-SCHEMA', `pnpm-add ${importer}:${section}.${name}: unused snapshot entry ${snapKey} is not reachable from ${name}@${value.version}`);
        }
    }
    importerObj[section] = insertSortedKey(existingSection, name, { specifier: value.specifier, version: value.version });
    lock['packages'] = packages;
    lock['snapshots'] = snapshots;
}
