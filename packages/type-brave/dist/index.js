/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-REGISTRY */
// The `brave` project type: fork-over-fork browser products built on top of
// Brave (`brave-core`) and Chromium Stable with pure-Git deterministic
// `upstream-base` materialization, Origin-first decommercialization GN flags,
// Plaster and `chromium_src` collision guards, and dual-upstream licensing.
import { makeAdvisory } from './advisory.js';
import { makeBrandImages } from './brandImages.js';
import { makeBuild } from './build.js';
import { configSchema, PLACEHOLDER_CONFIG } from './configSchema.js';
import { conventions } from './conventions.js';
import { generators } from './generators.js';
import { identity } from './identity.js';
import { makeLayers } from './layers.js';
import { makeLayout } from './layout.js';
import { makeLicensing } from './licensing.js';
import { standards } from './standards.js';
import { makeUpstreamBase } from './upstreamBase.js';
export const TYPE_ID = 'brave';
export const BASE_CAPABILITIES = ['brand-images', 'gen-brand', 'licensing', 'upgrade-advisory'];
export const CONFIGURABLE_CAPABILITIES = ['build-channels'];
export function projectTypeFor(config) {
    const capabilities = new Set(BASE_CAPABILITIES);
    return {
        id: TYPE_ID,
        capabilities,
        configurableCapabilities: new Set(CONFIGURABLE_CAPABILITIES),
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
function configure(typeConfig) {
    const parsed = configSchema.safeParse(typeConfig);
    return projectTypeFor(parsed.success ? parsed.data : PLACEHOLDER_CONFIG);
}
export const projectType = projectTypeFor(PLACEHOLDER_CONFIG);
export default projectType;
export { BRAVE_ADVISORY_READERS, makeAdvisory, makeBraveAdvisoryReaders } from './advisory.js';
export { codecs, familyNotes, makeBrandImages } from './brandImages.js';
export { braveGclientSyncCommand, dependencyProofOf, effectiveGnArgs, extractBraveGuardTestIds, makeBuild, writeArgsGnCommand } from './build.js';
export { bravePatchPathForTarget, bravePlasterPathForTarget, braveShadowPathForTarget, detectUnlistedPatchDirs, extractPatchTargetPath, flattenBravePatchName, parseBravePackageJson, parseRepositoriesCfg, renderBraveChromeVersion } from './bravePatches.js';
export { BRAVE_ORIGIN_DECOMMERCIALIZE_ARGS, BRAVE_TAG_PATTERN, configSchema, isSafeGnRepoPrefix, isSafeTreePath, PLACEHOLDER_CONFIG } from './configSchema.js';
export { conventions, SUBSYSTEMS } from './conventions.js';
export { brandGraft, featureIdentifier, featureSkeleton, generators } from './generators.js';
export { BRAVE_CHROMIUM_FINGERPRINTS, CHROMIUM_TAG_PATTERN, CHROMIUM_TAG_SHAPE, identity, parseChromeVersion } from './identity.js';
export { explainBravePath, makeLayers, shadowUpstreamPath, verifyShadowOverrides } from './layers.js';
export { DEFAULT_CLEANUP_WHITELIST, FORBIDDEN_PATCH_TARGETS, makeLayout, ownRootProblem, RESERVED_UPSTREAM_TOP_LEVEL } from './layout.js';
export { COMPONENT_LICENCE_DIRECTORY, DEFAULT_BRAVE_COMPONENT, DEFAULT_UPSTREAM_COMPONENT, DEFAULT_UPSTREAM_LICENCE_FILE, LICENCE_GUARD_PATH, makeLicensing } from './licensing.js';
export { standards } from './standards.js';
export { planBraveBrandingBatch } from './braveBranding.js';
export { makeUpstreamBase, planBraveUpstreamBase, verifyBraveDelta, verifyBraveTree } from './upstreamBase.js';
