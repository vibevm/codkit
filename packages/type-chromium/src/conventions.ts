/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-AREA-CONVENTIONS */
// Subsystems and conventions for Chromium-family forks.

import type { ConventionsArea } from '@codkit/type-api';

export const SUBSYSTEMS: readonly string[] = [
	'chrome',
	'content',
	'blink',
	'v8',
	'net',
	'base',
	'ui',
	'build',
	'embed',
	'privacy',
	'brand',
	'license',
	'test'
];

export const conventions: ConventionsArea = {
	subsystems: SUBSYSTEMS,
	forbiddenServiceIds: []
};
