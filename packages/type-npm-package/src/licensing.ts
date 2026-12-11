/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-LICENSING */
// Licensing answers for an npm package: supports both replacement profiles (PROP-019)
// and upstream-preserving open-source forks (patch-set UPL-1.0 + preserved MIT with
// an additive fork-author copyright line).

import type { LicensingArea, UpstreamPreservingLicensing } from '@codkit/type-api';
import type { NpmPackageTypeConfig } from './configSchema.ts';
import { manifestPathOf } from './identity.ts';
import { treePath } from './layout.ts';

export const DEFAULT_UPSTREAM_LICENCE_FILE = 'LICENSE';
export const DEFAULT_UPSTREAM_COMPONENT = 'upstream';
export const COMPONENT_LICENCE_DIRECTORY = 'licenses';
export const LICENCE_GUARD_PATH = 'delta/own/test/licence.leftovers.test.ts';

export function makeLicensing(config: NpmPackageTypeConfig): LicensingArea {
	const pkgRoot = config.packageRoot ?? '.';
	const directory = pkgRoot === '.' ? '' : pkgRoot;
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
		licenceFileDirectory: directory,
		componentLicenceDirectory: treePath(pkgRoot, COMPONENT_LICENCE_DIRECTORY),
		subsystem: 'license',
		fields: [{ target: manifestPathOf(pkgRoot), path: ['license'], role: 'expression' }],
		upstreamLicenceFiles: [{ path: treePath(pkgRoot, upstreamFile), component: upstreamComponent }],
		renderings: [],
		...(upstreamPreserving === undefined ? {} : { upstreamPreserving }),
		guard: () => ({
			path: LICENCE_GUARD_PATH,
			suite: 'describe',
			test: 'it',
			runnerDirectory: directory
		})
	};
}
