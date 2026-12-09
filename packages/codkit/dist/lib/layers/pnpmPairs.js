/** @scope spec://codkit/modules/codkit/PROP-005#OVERLAY-NON-PRODUCT-TARGETS */
// Cross-file pairing and validation between package manifests, pnpm-workspace.yaml,
// and pnpm-lock.yaml overlays.
import { ckError } from '../messages.js';
import { isAbsentExpectation } from './overlay.js';
import { isPnpmAddValue, isPnpmExpectation, isPnpmUpdateValue, pnpmAddVersionMatches } from './pnpmPrune.js';
export function isPnpmLockTarget(target) {
    return target === 'pnpm-lock.yaml' || target.endsWith('/pnpm-lock.yaml');
}
export function isPnpmWorkspaceTarget(target) {
    return target === 'pnpm-workspace.yaml' || target.endsWith('/pnpm-workspace.yaml');
}
export function isNpmLockTarget(target) {
    return target === 'package-lock.json' || target.endsWith('/package-lock.json');
}
export function isPackageManifestTarget(target) {
    return target === 'package.json' || target.endsWith('/package.json');
}
function directoryOf(filePath) {
    const slash = filePath.lastIndexOf('/');
    return slash < 0 ? '' : filePath.slice(0, slash);
}
function siblingTarget(filePath, fileName) {
    const dir = directoryOf(filePath);
    return dir === '' ? fileName : `${dir}/${fileName}`;
}
/** Resolve the manifest target path corresponding to a pnpm lockfile importer key. */
export function manifestTargetForPnpmImporter(lockTarget, importer) {
    const lockDir = directoryOf(lockTarget);
    if (importer === '.') {
        return lockDir === '' ? 'package.json' : `${lockDir}/package.json`;
    }
    return lockDir === '' ? `${importer}/package.json` : `${lockDir}/${importer}/package.json`;
}
/** Find the nearest enclosing pnpm-lock.yaml target in `lockTargets` for a package.json target. */
export function resolvePnpmLockForManifest(manifestTarget, lockTargets) {
    if (!isPackageManifestTarget(manifestTarget))
        return null;
    const manifestDir = directoryOf(manifestTarget);
    let best = null;
    for (const lockTarget of lockTargets) {
        if (!isPnpmLockTarget(lockTarget))
            continue;
        const lockDir = directoryOf(lockTarget);
        const matches = lockDir === '' || manifestDir === lockDir || manifestDir.startsWith(`${lockDir}/`);
        if (!matches)
            continue;
        if (best === null || lockDir.length > best.lockDir.length) {
            best = { lockTarget, lockDir };
        }
    }
    if (best === null)
        return null;
    const importer = manifestDir === best.lockDir ? '.' : best.lockDir === '' ? manifestDir : manifestDir.slice(best.lockDir.length + 1);
    return { lockTarget: best.lockTarget, importer };
}
function pathsEqual(left, right) {
    return left.length === right.length && left.every((part, index) => part === right[index]);
}
function renderPath(path) {
    return path.join('.');
}
function hasPnpmOperation(overlays, lockTarget, op, path, predicate) {
    return overlays.some((candidate) => candidate.target === lockTarget &&
        candidate.operations.some((other) => other.op === op && pathsEqual(other.path, path) && predicate(other)));
}
/**
 * Validate cross-file pairing between package.json, pnpm-workspace.yaml and
 * pnpm-lock.yaml overlays (`pnpm-prune`, `pnpm-prune-importer`, `pnpm-update`),
 * and refuse mixing npm and pnpm lockfile overlays in the same directory.
 */
export function validatePnpmDependencyPairs(overlays) {
    const pnpmLockTargets = [...new Set(overlays.map((entry) => entry.target).filter(isPnpmLockTarget))];
    const npmLockTargets = new Set(overlays.map((entry) => entry.target).filter(isNpmLockTarget));
    for (const lockTarget of pnpmLockTargets) {
        const siblingNpm = siblingTarget(lockTarget, 'package-lock.json');
        if (npmLockTargets.has(siblingNpm)) {
            throw ckError('OVERLAY-SCHEMA', `cannot combine ${siblingNpm} and ${lockTarget} overlays in the same directory`, 'keep only one lockfile format for a manifest directory');
        }
    }
    // Forward-check every pnpm-workspace.yaml remove-from-array against its sibling pnpm-lock.yaml.
    for (const workspace of overlays) {
        if (!isPnpmWorkspaceTarget(workspace.target))
            continue;
        const lockTarget = siblingTarget(workspace.target, 'pnpm-lock.yaml');
        for (const operation of workspace.operations) {
            if (operation.op !== 'remove-from-array' || !pathsEqual(operation.path, ['packages']) || typeof operation.value !== 'string') {
                continue;
            }
            const member = operation.value;
            const paired = hasPnpmOperation(overlays, lockTarget, 'pnpm-prune-importer', ['importers', member], () => true);
            if (!paired) {
                throw ckError('OVERLAY-SCHEMA', `${workspace.target}:packages removal of ${JSON.stringify(member)} has no matching pnpm-prune-importer in ${lockTarget}`, `add { "op": "pnpm-prune-importer", "path": ["importers", ${JSON.stringify(member)}] } to ${lockTarget}`, workspace.artifactPath);
            }
        }
    }
    // Reverse-check every pnpm-lock.yaml operation against its manifest or pnpm-workspace.yaml overlay.
    for (const lock of overlays) {
        if (!isPnpmLockTarget(lock.target))
            continue;
        const workspaceTarget = siblingTarget(lock.target, 'pnpm-workspace.yaml');
        for (const operation of lock.operations) {
            if (operation.op === 'pnpm-prune-importer') {
                const [, importer] = operation.path;
                if (operation.path.length !== 2 ||
                    operation.path[0] !== 'importers' ||
                    importer === undefined ||
                    importer === '' ||
                    importer === '.') {
                    throw ckError('OVERLAY-SCHEMA', `${lock.target}:${renderPath(operation.path)} must target ["importers", "<non-root importer>"]`, 'use a non-root workspace member path in pnpm-prune-importer', lock.artifactPath);
                }
                const paired = overlays.some((workspace) => workspace.target === workspaceTarget &&
                    workspace.operations.some((other) => other.op === 'remove-from-array' && pathsEqual(other.path, ['packages']) && other.value === importer));
                if (!paired) {
                    throw ckError('OVERLAY-SCHEMA', `${lock.target}:${renderPath(operation.path)} has no matching remove-from-array in ${workspaceTarget}`, `add { "op": "remove-from-array", "path": ["packages"], "value": ${JSON.stringify(importer)} } to ${workspaceTarget}`, lock.artifactPath);
                }
                continue;
            }
            if (operation.op === 'pnpm-add') {
                const [, importer, section, name] = operation.path;
                if (operation.path.length !== 4 ||
                    operation.path[0] !== 'importers' ||
                    importer === undefined ||
                    importer === '' ||
                    section === undefined ||
                    name === undefined ||
                    name === '') {
                    throw ckError('OVERLAY-SCHEMA', `${lock.target}:${renderPath(operation.path)} must target ["importers", "<importer>", "<section>", "<name>"]`, 'use a valid pnpm importer dependency path', lock.artifactPath);
                }
                if (!isAbsentExpectation(operation.expectUpstream)) {
                    throw ckError('OVERLAY-SCHEMA', `${lock.target}:${renderPath(operation.path)} requires expectUpstream: {"$absent": true}`, 'record expectUpstream: {"$absent": true} for a guarded pnpm-add operation', lock.artifactPath);
                }
                if (!isPnpmAddValue(operation.value) || !pnpmAddVersionMatches(operation.value.specifier, operation.value.version)) {
                    throw ckError('OVERLAY-SCHEMA', `${lock.target}:${renderPath(operation.path)} needs a valid pnpm-add value {specifier, version, packages?, snapshots?}`, 'provide exact specifier, matching version, and optional transitive packages/snapshots with resolution.integrity', lock.artifactPath);
                }
                const addValue = operation.value;
                const manifestTarget = manifestTargetForPnpmImporter(lock.target, importer);
                const paired = overlays.some((manifest) => manifest.target === manifestTarget &&
                    manifest.operations.some((other) => other.op === 'set' &&
                        pathsEqual(other.path, [section, name]) &&
                        other.value === addValue.specifier &&
                        isAbsentExpectation(other.expectUpstream)));
                if (!paired) {
                    throw ckError('OVERLAY-SCHEMA', `${lock.target}:${renderPath(operation.path)} has no matching dependency addition in ${manifestTarget}`, 'add a manifest overlay set operation with the same section, name, exact version and expectUpstream: {"$absent": true}', lock.artifactPath);
                }
                continue;
            }
            if (operation.op !== 'pnpm-prune' && operation.op !== 'pnpm-update')
                continue;
            const [, importer, section, name] = operation.path;
            if (operation.path.length !== 4 ||
                operation.path[0] !== 'importers' ||
                importer === undefined ||
                importer === '' ||
                section === undefined ||
                name === undefined ||
                name === '') {
                throw ckError('OVERLAY-SCHEMA', `${lock.target}:${renderPath(operation.path)} must target ["importers", "<importer>", "<section>", "<name>"]`, 'use a valid pnpm importer dependency path', lock.artifactPath);
            }
            const manifestTarget = manifestTargetForPnpmImporter(lock.target, importer);
            if (!isPnpmExpectation(operation.expectUpstream)) {
                throw ckError('OVERLAY-SCHEMA', `${lock.target}:${renderPath(operation.path)} requires expectUpstream: {specifier, version}`, 'record both specifier and resolved version from the pin pnpm-lock.yaml', lock.artifactPath);
            }
            const expectedSpec = operation.expectUpstream.specifier;
            if (operation.op === 'pnpm-prune') {
                const paired = overlays.some((manifest) => manifest.target === manifestTarget &&
                    manifest.operations.some((other) => other.op === 'remove' && pathsEqual(other.path, [section, name]) && other.expectUpstream === expectedSpec));
                if (!paired) {
                    throw ckError('OVERLAY-SCHEMA', `${lock.target}:${renderPath(operation.path)} has no matching remove in ${manifestTarget}`, 'add a manifest overlay remove operation with the same section, name and expectUpstream specifier', lock.artifactPath);
                }
            }
            else {
                if (!isPnpmUpdateValue(operation.value)) {
                    throw ckError('OVERLAY-SCHEMA', `${lock.target}:${renderPath(operation.path)} needs a dependency-free pnpm-update value {specifier, version, package}`, 'provide exact specifier, version and dependency-free package metadata with resolution.integrity', lock.artifactPath);
                }
                const updateValue = operation.value;
                const paired = overlays.some((manifest) => manifest.target === manifestTarget &&
                    manifest.operations.some((other) => other.op === 'set' &&
                        pathsEqual(other.path, [section, name]) &&
                        other.value === updateValue.specifier &&
                        other.value === updateValue.version &&
                        other.expectUpstream === expectedSpec));
                if (!paired) {
                    throw ckError('OVERLAY-SCHEMA', `${lock.target}:${renderPath(operation.path)} has no matching manifest version update in ${manifestTarget}`, 'update the manifest dependency and its pnpm-lock.yaml entry with matching exact versions and expectUpstream', lock.artifactPath);
                }
            }
        }
    }
}
/** Check whether a manifest `remove` operation is paired with a matching `pnpm-prune` operation. */
export function hasPairedPnpmPrune(overlays, manifestTarget, operation) {
    const pnpmLockTargets = [...new Set(overlays.map((entry) => entry.target).filter(isPnpmLockTarget))];
    const resolved = resolvePnpmLockForManifest(manifestTarget, pnpmLockTargets);
    if (resolved === null)
        return false;
    const [section, name] = operation.path;
    if (section === undefined || name === undefined || typeof operation.expectUpstream !== 'string')
        return false;
    return hasPnpmOperation(overlays, resolved.lockTarget, 'pnpm-prune', ['importers', resolved.importer, section, name], (other) => isPnpmExpectation(other.expectUpstream) && other.expectUpstream.specifier === operation.expectUpstream);
}
/** Check whether a manifest `set` dependency update is paired with a matching `pnpm-update` operation. */
export function hasPairedPnpmUpdate(overlays, manifestTarget, operation) {
    const pnpmLockTargets = [...new Set(overlays.map((entry) => entry.target).filter(isPnpmLockTarget))];
    const resolved = resolvePnpmLockForManifest(manifestTarget, pnpmLockTargets);
    if (resolved === null)
        return false;
    const [section, name] = operation.path;
    if (section === undefined || name === undefined || typeof operation.value !== 'string' || typeof operation.expectUpstream !== 'string') {
        return false;
    }
    return hasPnpmOperation(overlays, resolved.lockTarget, 'pnpm-update', ['importers', resolved.importer, section, name], (other) => isPnpmExpectation(other.expectUpstream) &&
        other.expectUpstream.specifier === operation.expectUpstream &&
        isPnpmUpdateValue(other.value) &&
        other.value.specifier === operation.value &&
        other.value.version === operation.value);
}
/** Check whether a manifest `set` dependency addition (`$absent`) is paired with a matching `pnpm-add` operation. */
export function hasPairedPnpmAdd(overlays, manifestTarget, operation) {
    if (!isAbsentExpectation(operation.expectUpstream))
        return false;
    const pnpmLockTargets = [...new Set(overlays.map((entry) => entry.target).filter(isPnpmLockTarget))];
    const resolved = resolvePnpmLockForManifest(manifestTarget, pnpmLockTargets);
    if (resolved === null)
        return false;
    const [section, name] = operation.path;
    if (section === undefined || name === undefined || typeof operation.value !== 'string' || operation.value.length === 0) {
        return false;
    }
    return hasPnpmOperation(overlays, resolved.lockTarget, 'pnpm-add', ['importers', resolved.importer, section, name], (other) => isAbsentExpectation(other.expectUpstream) &&
        isPnpmAddValue(other.value) &&
        other.value.specifier === operation.value &&
        pnpmAddVersionMatches(operation.value, other.value.version));
}
