/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-REGISTRY */
// The `npm-package` project type: models an arbitrary npm package or workspace
// monorepo upstream with declarative overlays, packaging, upgrade advisory, and
// both replacement and upstream-preserving additive-copyright licensing.

import type { Capability, ProjectType } from '@codkit/type-api';
import { makeAdvisory } from './advisory.ts';
import { makeBuild } from './build.ts';
import { configSchema, PLACEHOLDER_CONFIG } from './configSchema.ts';
import type { NpmPackageTypeConfig } from './configSchema.ts';
import { conventions } from './conventions.ts';
import { generators } from './generators.ts';
import { makeIdentity } from './identity.ts';
import { makeLayers } from './layers.ts';
import { makeLayout } from './layout.ts';
import { makeLicensing } from './licensing.ts';
import { standards } from './standards.ts';

export const TYPE_ID = 'npm-package';

export const BASE_CAPABILITIES: readonly Capability[] = ['config-overlay', 'licensing', 'upgrade-advisory'];

export const CONFIGURABLE_CAPABILITIES: readonly Capability[] = ['build-channels'];

export function projectTypeFor(config: NpmPackageTypeConfig): ProjectType {
	const capabilities = new Set<Capability>(BASE_CAPABILITIES);
	if ((config.commands?.compile?.length ?? 0) > 0) {
		capabilities.add('build-channels');
	}
	return {
		id: TYPE_ID,
		capabilities,
		configurableCapabilities: new Set<Capability>(CONFIGURABLE_CAPABILITIES),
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

function configure(typeConfig: unknown): ProjectType {
	const parsed = configSchema.safeParse(typeConfig);
	return projectTypeFor(parsed.success ? parsed.data : PLACEHOLDER_CONFIG);
}

export const projectType: ProjectType = projectTypeFor(PLACEHOLDER_CONFIG);

export default projectType;

export { makeAdvisory } from './advisory.ts';
export { dependencyProofOf, makeBuild, toCommand, watchProfileOf } from './build.ts';
export { argvOf, configSchema, isSafeTreePath, PACKAGE_MANAGERS, PLACEHOLDER_CONFIG } from './configSchema.ts';
export type { NpmPackageTypeConfig, PackageManager } from './configSchema.ts';
export { conventions, SUBSYSTEMS } from './conventions.ts';
export { featureConstant, featureSkeleton, generators } from './generators.ts';
export { DEFAULT_TAG_PATTERN, makeIdentity, manifestPathOf, ROOT_MANIFEST_PATH, tagPatternOf } from './identity.ts';
export { makeLayers, overlayTargetsOf } from './layers.ts';
export { DEFAULT_CLEANUP_WHITELIST, LOCKFILES, makeLayout, ownRootProblem, treePath } from './layout.ts';
export {
	COMPONENT_LICENCE_DIRECTORY,
	DEFAULT_UPSTREAM_COMPONENT,
	DEFAULT_UPSTREAM_LICENCE_FILE,
	LICENCE_GUARD_PATH,
	makeLicensing
} from './licensing.ts';
export { standards } from './standards.ts';
