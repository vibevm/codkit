/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-LAYERS */
// Layer hooks for Chromium-family forks: opt-in `shadowRoot` (`chromium_src`
// convention inside `delta/own`) verified for upstream existence and patch
// collisions during `codkit verify`, and reported by `codkit explain`.

import type { ExplainedLayer, ExplainPathContext, LayersArea, OwnVerifyContext, OwnVerifyProblem } from '@codkit/type-api';
import type { ChromiumTypeConfig } from './configSchema.ts';

export function shadowUpstreamPath(ownFile: string, shadowRoot: string): string | null {
	const prefix = `${shadowRoot}/`;
	if (!ownFile.startsWith(prefix)) {
		return null;
	}
	const rest = ownFile.slice(prefix.length);
	return rest === '' ? null : rest;
}

export function verifyShadowOverrides(context: OwnVerifyContext, shadowRoot: string): readonly OwnVerifyProblem[] {
	const problems: OwnVerifyProblem[] = [];
	for (const ownFile of context.ownFiles) {
		const upstreamPath = shadowUpstreamPath(ownFile, shadowRoot);
		if (upstreamPath === null) {
			continue;
		}
		if (!context.upstreamExists(upstreamPath)) {
			problems.push({
				path: `delta/own/${ownFile}`,
				detail: `shadow override delta/own/${ownFile} targets "${upstreamPath}", which does not exist at the configured upstream pin`,
				hint: 'remove the stale shadow override or update its path to match the upstream file'
			});
		}
		if (context.patchedTargets.has(upstreamPath)) {
			problems.push({
				path: `delta/own/${ownFile}`,
				detail: `shadow override delta/own/${ownFile} collides with a .ckpatch targeting the same upstream file "${upstreamPath}"`,
				hint: 'keep one owner per upstream file: either a shadow override or a .ckpatch, not both'
			});
		}
	}
	return problems;
}

export function explainShadowOverride(context: ExplainPathContext, shadowRoot: string): readonly ExplainedLayer[] {
	const shadowFile = `${shadowRoot}/${context.path}`;
	if (!context.ownFiles.includes(shadowFile)) {
		return [];
	}
	return [
		{
			layer: 'shadow-override',
			artifact: `delta/own/${shadowFile}`,
			detail: `compile-time shadow override materialized at ${context.ownRoot}/${shadowFile}`
		}
	];
}

export function makeLayers(config: ChromiumTypeConfig): LayersArea {
	const shadowRoot = config.shadowRoot;
	return {
		overlayTargets: [],
		ownExtensions: null,
		serviceOverride: null,
		entryModule: null,
		bundles: null,
		...(shadowRoot === undefined
			? {}
			: {
					verifyOwn: (context) => verifyShadowOverrides(context, shadowRoot),
					explainPath: (context) => explainShadowOverride(context, shadowRoot)
				})
	};
}
