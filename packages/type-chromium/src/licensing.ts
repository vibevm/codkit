/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-LICENSING */
// Licensing answers for Chromium-family forks: supports both replacement profiles
// and upstream-preserving BSD-3-Clause forks.

import type { LicensingArea, UpstreamPreservingLicensing } from '@codkit/type-api';
import type { ChromiumTypeConfig } from './configSchema.ts';

export const DEFAULT_UPSTREAM_LICENCE_FILE = 'LICENSE';
export const DEFAULT_UPSTREAM_COMPONENT = 'chromium';
export const COMPONENT_LICENCE_DIRECTORY = 'licenses';
export const LICENCE_GUARD_PATH = 'delta/own/test/licence_leftovers_unittest.cc';

export function makeLicensing(config: ChromiumTypeConfig): LicensingArea {
	const upstreamFile = config.licensing?.upstreamLicenceFile ?? DEFAULT_UPSTREAM_LICENCE_FILE;
	const upstreamComponent = config.licensing?.upstreamComponent ?? DEFAULT_UPSTREAM_COMPONENT;
	const declaredPreserving = config.licensing?.upstreamPreserving;
	const upstreamPreserving: UpstreamPreservingLicensing | undefined =
		declaredPreserving === undefined
			? undefined
			: {
					patchSetLicence: declaredPreserving.patchSetLicence,
					patchSetLicenceFile: declaredPreserving.patchSetLicenceFile ?? 'LICENSE.md',
					preservedExpression: declaredPreserving.preservedExpression,
					additiveNotice: declaredPreserving.additiveNotice,
					upstreamLicenceFiles: declaredPreserving.upstreamLicenceFiles
				};
	return {
		headerStyle: 'line',
		licenceFileDirectory: '',
		componentLicenceDirectory: COMPONENT_LICENCE_DIRECTORY,
		subsystem: 'license',
		fields: [],
		upstreamLicenceFiles: [{ path: upstreamFile, component: upstreamComponent }],
		renderings: [],
		...(upstreamPreserving === undefined ? {} : { upstreamPreserving }),
		guard: () => ({
			path: LICENCE_GUARD_PATH,
			suite: 'TEST',
			test: 'TEST'
		})
	};
}
