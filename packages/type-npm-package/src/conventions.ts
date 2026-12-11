/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-CONVENTIONS */
// Subsystems and conventions for an npm package patch set.

import type { ConventionsArea } from '@codkit/type-api';

export const SUBSYSTEMS: readonly string[] = ['pkg', 'cli', 'core', 'build', 'config', 'docs', 'license', 'test'];

export const conventions: ConventionsArea = {
	subsystems: SUBSYSTEMS,
	forbiddenServiceIds: []
};
