/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-REGISTRY */
// The `chromium` project type: models Chromium-family browser forks with
// 4-part version tags, nested Git repo protection, shadowRoot overrides,
// touched-upstream file budgets, GN/gclient orchestration, and multi-language
// guard-test extraction.

import type { Capability, ProjectType } from '@codkit/type-api';
import { advisory } from './advisory.ts';
import { brandImages } from './brandImages.ts';
import { makeBuild } from './build.ts';
import { configSchema, PLACEHOLDER_CONFIG } from './configSchema.ts';
import type { ChromiumTypeConfig } from './configSchema.ts';
import { conventions } from './conventions.ts';
import { generators } from './generators.ts';
import { identity } from './identity.ts';
import { makeLayers } from './layers.ts';
import { makeLayout } from './layout.ts';
import { makeLicensing } from './licensing.ts';
import { standards } from './standards.ts';

export const TYPE_ID = 'chromium';

export const BASE_CAPABILITIES: readonly Capability[] = ['brand-images', 'gen-brand', 'licensing', 'upgrade-advisory'];

export const CONFIGURABLE_CAPABILITIES: readonly Capability[] = ['build-channels'];

export function projectTypeFor(config: ChromiumTypeConfig): ProjectType {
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
		advisory,
		brandImages,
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

export { advisory, CHROMIUM_ADVISORY_READERS } from './advisory.ts';
export { brandImages, codecs, familyNotes, targets } from './brandImages.ts';
export { dependencyProofOf, extractChromiumGuardTestIds, gclientSyncCommand, makeBuild, writeArgsGnCommand } from './build.ts';
export { configSchema, isSafeTreePath, PLACEHOLDER_CONFIG } from './configSchema.ts';
export type { ChromiumTypeConfig } from './configSchema.ts';
export { conventions, SUBSYSTEMS } from './conventions.ts';
export { brandGraft, featureIdentifier, featureSkeleton, generators } from './generators.ts';
export { CHROMIUM_FINGERPRINTS, CHROMIUM_TAG_PATTERN, CHROMIUM_TAG_SHAPE, identity, parseChromeVersion } from './identity.ts';
export { explainShadowOverride, makeLayers, shadowUpstreamPath, verifyShadowOverrides } from './layers.ts';
export { DEFAULT_CLEANUP_WHITELIST, FORBIDDEN_PATCH_TARGETS, makeLayout, ownRootProblem, RESERVED_UPSTREAM_TOP_LEVEL } from './layout.ts';
export {
	COMPONENT_LICENCE_DIRECTORY,
	DEFAULT_UPSTREAM_COMPONENT,
	DEFAULT_UPSTREAM_LICENCE_FILE,
	LICENCE_GUARD_PATH,
	makeLicensing
} from './licensing.ts';
export { standards } from './standards.ts';
