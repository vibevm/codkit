/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-REGISTRY */
// The `chromium` project type: models Chromium-family browser forks with
// 4-part version tags, nested Git repo protection, shadowRoot overrides,
// touched-upstream file budgets, GN/gclient orchestration, and multi-language
// guard-test extraction.
import { advisory } from './advisory.js';
import { brandImages } from './brandImages.js';
import { makeBuild } from './build.js';
import { configSchema, PLACEHOLDER_CONFIG } from './configSchema.js';
import { conventions } from './conventions.js';
import { generators } from './generators.js';
import { identity } from './identity.js';
import { makeLayers } from './layers.js';
import { makeLayout } from './layout.js';
import { makeLicensing } from './licensing.js';
import { standards } from './standards.js';
export const TYPE_ID = 'chromium';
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
        advisory,
        brandImages,
        licensing: makeLicensing(config),
        standards,
        conventions,
        generators,
        configure
    };
}
function configure(typeConfig) {
    const parsed = configSchema.safeParse(typeConfig);
    return projectTypeFor(parsed.success ? parsed.data : PLACEHOLDER_CONFIG);
}
export const projectType = projectTypeFor(PLACEHOLDER_CONFIG);
export default projectType;
export { advisory, CHROMIUM_ADVISORY_READERS } from './advisory.js';
export { brandImages, codecs, familyNotes, targets } from './brandImages.js';
export { dependencyProofOf, extractChromiumGuardTestIds, gclientSyncCommand, makeBuild, writeArgsGnCommand } from './build.js';
export { configSchema, isSafeTreePath, PLACEHOLDER_CONFIG } from './configSchema.js';
export { conventions, SUBSYSTEMS } from './conventions.js';
export { brandGraft, featureIdentifier, featureSkeleton, generators } from './generators.js';
export { CHROMIUM_FINGERPRINTS, CHROMIUM_TAG_PATTERN, CHROMIUM_TAG_SHAPE, identity, parseChromeVersion } from './identity.js';
export { explainShadowOverride, makeLayers, shadowUpstreamPath, verifyShadowOverrides } from './layers.js';
export { DEFAULT_CLEANUP_WHITELIST, FORBIDDEN_PATCH_TARGETS, makeLayout, ownRootProblem, RESERVED_UPSTREAM_TOP_LEVEL } from './layout.js';
export { COMPONENT_LICENCE_DIRECTORY, DEFAULT_UPSTREAM_COMPONENT, DEFAULT_UPSTREAM_LICENCE_FILE, LICENCE_GUARD_PATH, makeLicensing } from './licensing.js';
export { standards } from './standards.js';
