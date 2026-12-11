/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-REGISTRY */
// The `npm-package` project type: models an arbitrary npm package or workspace
// monorepo upstream with declarative overlays, packaging, upgrade advisory, and
// both replacement and upstream-preserving additive-copyright licensing.
import { makeAdvisory } from './advisory.js';
import { makeBuild } from './build.js';
import { configSchema, PLACEHOLDER_CONFIG } from './configSchema.js';
import { conventions } from './conventions.js';
import { generators } from './generators.js';
import { makeIdentity } from './identity.js';
import { makeLayers } from './layers.js';
import { makeLayout } from './layout.js';
import { makeLicensing } from './licensing.js';
import { standards } from './standards.js';
export const TYPE_ID = 'npm-package';
export const BASE_CAPABILITIES = ['config-overlay', 'licensing', 'upgrade-advisory'];
export const CONFIGURABLE_CAPABILITIES = ['build-channels'];
export function projectTypeFor(config) {
    const capabilities = new Set(BASE_CAPABILITIES);
    if ((config.commands?.compile?.length ?? 0) > 0) {
        capabilities.add('build-channels');
    }
    return {
        id: TYPE_ID,
        capabilities,
        configurableCapabilities: new Set(CONFIGURABLE_CAPABILITIES),
        configSchema,
        identity: makeIdentity(config),
        layout: makeLayout(config),
        layers: makeLayers(config),
        build: makeBuild(config),
        advisory: makeAdvisory(config),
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
export { makeAdvisory } from './advisory.js';
export { dependencyProofOf, makeBuild, toCommand, watchProfileOf } from './build.js';
export { argvOf, configSchema, isSafeTreePath, PACKAGE_MANAGERS, PLACEHOLDER_CONFIG } from './configSchema.js';
export { conventions, SUBSYSTEMS } from './conventions.js';
export { featureConstant, featureSkeleton, generators } from './generators.js';
export { DEFAULT_TAG_PATTERN, makeIdentity, manifestPathOf, ROOT_MANIFEST_PATH, tagPatternOf } from './identity.js';
export { makeLayers, overlayTargetsOf } from './layers.js';
export { DEFAULT_CLEANUP_WHITELIST, LOCKFILES, makeLayout, ownRootProblem, treePath } from './layout.js';
export { COMPONENT_LICENCE_DIRECTORY, DEFAULT_UPSTREAM_COMPONENT, DEFAULT_UPSTREAM_LICENCE_FILE, LICENCE_GUARD_PATH, makeLicensing } from './licensing.js';
export { standards } from './standards.js';
