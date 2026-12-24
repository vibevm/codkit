/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-REGISTRY */
// The `brave` project type: fork-over-fork browser products built on top of
// Brave (`brave-core`) and Chromium Stable with pure-Git deterministic
// `upstream-base` materialization, Origin-first decommercialization GN flags,
// Plaster and `chromium_src` collision guards, and dual-upstream licensing.

import type { Capability, ProjectType } from '@codkit/type-api';
import { makeAdvisory } from './advisory.ts';
import { makeBrandImages } from './brandImages.ts';
import { makeBuild } from './build.ts';
import { configSchema, PLACEHOLDER_CONFIG } from './configSchema.ts';
import type { BraveTypeConfig } from './configSchema.ts';
import { conventions } from './conventions.ts';
import { generators } from './generators.ts';
import { identity } from './identity.ts';
import { makeLayers } from './layers.ts';
import { makeLayout } from './layout.ts';
import { makeLicensing } from './licensing.ts';
import { standards } from './standards.ts';
import { makeUpstreamBase } from './upstreamBase.ts';

export const TYPE_ID = 'brave';

export const BASE_CAPABILITIES: readonly Capability[] = ['brand-images', 'gen-brand', 'licensing', 'upgrade-advisory'];

export const CONFIGURABLE_CAPABILITIES: readonly Capability[] = ['build-channels'];

export function projectTypeFor(config: BraveTypeConfig): ProjectType {
	const capabilities = new Set<Capability>(BASE_CAPABILITIES);
	return {
		id: TYPE_ID,
		capabilities,
		configurableCapabilities: new Set<Capability>(CONFIGURABLE_CAPABILITIES),
		configSchema,
		identity,
		layout: makeLayout(config),
		layers: makeLayers(config),
		build: makeBuild(config),
		advisory: makeAdvisory(config),
		brandImages: makeBrandImages(config),
		licensing: makeLicensing(config),
		standards,
		conventions,
		generators,
		upstreamBase: makeUpstreamBase(config, projectTypeFor),
		configure
	};
}

function configure(typeConfig: unknown): ProjectType {
	const parsed = configSchema.safeParse(typeConfig);
	return projectTypeFor(parsed.success ? parsed.data : PLACEHOLDER_CONFIG);
}

export const projectType: ProjectType = projectTypeFor(PLACEHOLDER_CONFIG);

export default projectType;

export { BRAVE_ADVISORY_READERS, makeAdvisory, makeBraveAdvisoryReaders } from './advisory.ts';
export { codecs, familyNotes, makeBrandImages } from './brandImages.ts';
export {
	braveGclientSyncCommand,
	dependencyProofOf,
	effectiveGnArgs,
	extractBraveGuardTestIds,
	makeBuild,
	writeArgsGnCommand
} from './build.ts';
export {
	bravePatchPathForTarget,
	bravePlasterPathForTarget,
	braveShadowPathForTarget,
	detectUnlistedPatchDirs,
	extractPatchTargetPath,
	flattenBravePatchName,
	parseBravePackageJson,
	parseRepositoriesCfg,
	renderBraveChromeVersion
} from './bravePatches.ts';
export {
	BRAVE_ORIGIN_DECOMMERCIALIZE_ARGS,
	BRAVE_TAG_PATTERN,
	configSchema,
	isSafeGnRepoPrefix,
	isSafeTreePath,
	PLACEHOLDER_CONFIG
} from './configSchema.ts';
export type { BraveLayerConfig, BraveTypeConfig } from './configSchema.ts';
export { conventions, SUBSYSTEMS } from './conventions.ts';
export { brandGraft, featureIdentifier, featureSkeleton, generators } from './generators.ts';
export { BRAVE_CHROMIUM_FINGERPRINTS, CHROMIUM_TAG_PATTERN, CHROMIUM_TAG_SHAPE, identity, parseChromeVersion } from './identity.ts';
export { explainBravePath, makeLayers, shadowUpstreamPath, verifyShadowOverrides } from './layers.ts';
export { DEFAULT_CLEANUP_WHITELIST, FORBIDDEN_PATCH_TARGETS, makeLayout, ownRootProblem, RESERVED_UPSTREAM_TOP_LEVEL } from './layout.ts';
export {
	COMPONENT_LICENCE_DIRECTORY,
	DEFAULT_BRAVE_COMPONENT,
	DEFAULT_UPSTREAM_COMPONENT,
	DEFAULT_UPSTREAM_LICENCE_FILE,
	LICENCE_GUARD_PATH,
	makeLicensing
} from './licensing.ts';
export { standards } from './standards.ts';
export { planBraveBrandingBatch } from './braveBranding.ts';
export { makeUpstreamBase, planBraveUpstreamBase, verifyBraveDelta, verifyBraveTree } from './upstreamBase.ts';
