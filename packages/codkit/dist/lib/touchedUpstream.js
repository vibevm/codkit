/** @scope spec://codkit/modules/codkit/PROP-006#root */
// Distinct upstream files touched by a patch set across all upstream-targeting
// layers (patches, rewrite rules, config overlays, resource replacements, and
// removed files). Own code (`delta/own`) is intentionally excluded because the
// budget measures upstream surface area, not patch-set-owned code.
import { loadConventions } from './conventionsFile.js';
import { loadPatches } from './inventory.js';
import { loadOverlays } from './layers/overlay.js';
import { loadRemoved } from './layers/removed.js';
import { loadResourceMap } from './layers/resource.js';
import { loadRules } from './layers/rule.js';
/** Deduplicate and sort distinct upstream target paths across all non-own layers. */
export function collectTouchedUpstreamFiles(inputs) {
    const set = new Set();
    for (const target of inputs.patchTargets)
        set.add(target);
    for (const target of inputs.ruleTargets)
        set.add(target);
    for (const target of inputs.overlayTargets)
        set.add(target);
    for (const target of inputs.resourceTargets)
        set.add(target);
    for (const target of inputs.removedPaths)
        set.add(target);
    return [...set].sort((left, right) => Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8')));
}
/** Load the delta layers of a patch set and return every distinct touched upstream path. */
export function touchedUpstreamFilesOf(patchesDir, type) {
    const conventions = loadConventions(type, patchesDir);
    const patches = loadPatches(patchesDir, conventions);
    const rules = loadRules(patchesDir);
    const overlays = loadOverlays(patchesDir, type);
    const resources = loadResourceMap(patchesDir)?.entries ?? [];
    const removed = loadRemoved(patchesDir).entries;
    return collectTouchedUpstreamFiles({
        patchTargets: patches.map((entry) => entry.patch.targetPath),
        ruleTargets: rules.map((rule) => rule.target),
        overlayTargets: overlays.map((overlay) => overlay.target),
        resourceTargets: resources.map((entry) => entry.target),
        removedPaths: removed.filter((entry) => entry.kind === 'file' || entry.kind === 'directory').map((entry) => entry.target)
    });
}
/** Distinct upstream source paths (patches, rules, overlays, removed), excluding resource replacements. */
export function touchedUpstreamSourceFilesOf(patchesDir, type) {
    const conventions = loadConventions(type, patchesDir);
    const patches = loadPatches(patchesDir, conventions);
    const rules = loadRules(patchesDir);
    const overlays = loadOverlays(patchesDir, type);
    const removed = loadRemoved(patchesDir).entries;
    return collectTouchedUpstreamFiles({
        patchTargets: patches.map((entry) => entry.patch.targetPath),
        ruleTargets: rules.map((rule) => rule.target),
        overlayTargets: overlays.map((overlay) => overlay.target),
        resourceTargets: [],
        removedPaths: removed.filter((entry) => entry.kind === 'file' || entry.kind === 'directory').map((entry) => entry.target)
    });
}
