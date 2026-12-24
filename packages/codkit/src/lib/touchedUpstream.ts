/** @scope spec://codkit/modules/codkit/PROP-006#root */
// Distinct upstream files touched by a patch set across all upstream-targeting
// layers (patches, rewrite rules, config overlays, resource replacements, and
// removed files). Own code (`delta/own`) is intentionally excluded because the
// budget measures upstream surface area, not patch-set-owned code.

import type { ProjectType } from '@codkit/type-api';
import { loadConventions } from './conventionsFile.ts';
import { loadPatches } from './inventory.ts';
import { loadOverlays } from './layers/overlay.ts';
import { loadRemoved } from './layers/removed.ts';
import { loadResourceMap } from './layers/resource.ts';
import { loadRules } from './layers/rule.ts';

export type TouchedUpstreamInputs = {
	readonly patchTargets: readonly string[];
	readonly ruleTargets: readonly string[];
	readonly overlayTargets: readonly string[];
	readonly resourceTargets: readonly string[];
	readonly removedPaths: readonly string[];
};

/** Deduplicate and sort distinct upstream target paths across all non-own layers. */
export function collectTouchedUpstreamFiles(inputs: TouchedUpstreamInputs): readonly string[] {
	const set = new Set<string>();
	for (const target of inputs.patchTargets) set.add(target);
	for (const target of inputs.ruleTargets) set.add(target);
	for (const target of inputs.overlayTargets) set.add(target);
	for (const target of inputs.resourceTargets) set.add(target);
	for (const target of inputs.removedPaths) set.add(target);
	return [...set].sort((left, right) => Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8')));
}

/** Load the delta layers of a patch set and return every distinct touched upstream path. */
export function touchedUpstreamFilesOf(patchesDir: string, type: ProjectType): readonly string[] {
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
export function touchedUpstreamSourceFilesOf(patchesDir: string, type: ProjectType): readonly string[] {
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
