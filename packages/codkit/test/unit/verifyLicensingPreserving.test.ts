// unit: upstream-preserving additive-copyright licensing mode (PROP-016 / PROP-019).

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ProjectType } from '@codkit/type-api';
import { loadConfig } from '../../src/lib/configFile.ts';
import { Output } from '../../src/lib/jsonOut.ts';
import { encodePatchName } from '../../src/lib/patchFormat.ts';
import { runSave } from '../../src/lib/saveEngine.ts';
import { runSync } from '../../src/lib/syncEngine.ts';
import { runVerify } from '../../src/lib/verifyEngine.ts';
import { makePatchSet } from '../fixtures/makePatchSet.ts';
import { fixtureCommit, fixtureGit, makeUpstream } from '../fixtures/makeUpstream.ts';
import { projectType as stubProjectType } from '../fixtures/stubType.ts';
import { cleanupTempRoots, makeTempRoot } from '../support/tmp.ts';

afterAll(cleanupTempRoots);

function makePreservingType(additiveNotice: string): ProjectType {
	return {
		...stubProjectType,
		capabilities: new Set([...stubProjectType.capabilities, 'licensing']),
		licensing: {
			headerStyle: 'line',
			licenceFileDirectory: '',
			componentLicenceDirectory: 'licenses',
			subsystem: 'shell',
			fields: [{ target: 'package.json', path: ['license'], role: 'expression' }],
			upstreamLicenceFiles: [{ path: 'LICENSE', component: 'upstream' }],
			renderings: [],
			upstreamPreserving: {
				patchSetLicence: 'Universal Permissive License (UPL), Version 1.0',
				patchSetLicenceFile: 'LICENSE.md',
				preservedExpression: 'MIT',
				additiveNotice,
				upstreamLicenceFiles: ['LICENSE']
			},
			guard: () => ({ path: 'delta/own/test/licence.leftovers.test.ts', suite: 'describe', test: 'it' })
		}
	};
}

function silentOutput(command: string): Output {
	return new Output({ command, version: '1.1.0', jsonMode: false, streams: { writeOut: () => {}, writeErr: () => {} } });
}

describe('upstreamPreserving licensing mode', () => {
	it('verifies UPL-1.0 patch-set licence + preserved MIT with additive copyright notice and exempts LICENSE modify patches from markers', () => {
		const notice = 'Copyright (c) 2026 Fork Author <author@example.org>';
		const upstreamDir = makeTempRoot('lic-pres-up');
		const baseUpstream = makeUpstream(upstreamDir);
		fixtureGit(upstreamDir, ['checkout', '--quiet', baseUpstream.t1.sha]);
		writeFileSync(join(upstreamDir, 'package.json'), '{\n\t"name": "fixture-app",\n\t"license": "MIT"\n}\n', 'utf8');
		writeFileSync(
			join(upstreamDir, 'LICENSE'),
			'The MIT License (MIT)\n\nCopyright (c) 2016-2026 Upstream Author\n\nPermission is hereby granted, free of charge...\n',
			'utf8'
		);
		const newSha = fixtureCommit(upstreamDir, 'fixture: add MIT package.json and LICENSE', '2026-04-02T00:00:00Z');
		fixtureGit(upstreamDir, ['tag', '-f', 't1', newSha]);
		const upstream = { ...baseUpstream, t1: { ...baseUpstream.t1, sha: newSha } };

		const patchesDir = makeTempRoot('lic-pres-patches');
		makePatchSet(patchesDir, upstream);
		const pinText = `${upstream.t1.tag}@${upstream.t1.sha}`;
		const type = makePreservingType(notice);
		const config = loadConfig(patchesDir)!;
		const resolution = { path: upstreamDir, source: 'flag' as const, exists: true, warning: null };

		// 1. Before adding LICENSE.md and LICENSE patch, verify reports LICENSE-SURFACE findings.
		expect(
			runSync({ patchesDir, resolution, config, type, out: silentOutput('load'), fresh: true, dryRun: false, verbose: false }).exitCode
		).toBe(0);
		const before = runVerify({ patchesDir, resolution, config, type });
		expect(before.findings.some((f) => f.code === 'LICENSE-SURFACE' && f.file === 'LICENSE.md')).toBe(true);
		expect(before.findings.some((f) => f.code === 'LICENSE-SURFACE' && f.file === 'LICENSE')).toBe(true);

		// 2. Add UPL-1.0 LICENSE.md in patch-set and additive copyright modify patch on extensionless LICENSE.
		writeFileSync(join(patchesDir, 'LICENSE.md'), `${notice}\n\nUniversal Permissive License (UPL), Version 1.0\n`, 'utf8');
		const licensePatchPath = join(patchesDir, 'delta', 'patches', encodePatchName('LICENSE'));
		writeFileSync(
			licensePatchPath,
			[
				'# codkit-patch: 2',
				'# id: CK-shell-920',
				'# type: modify',
				'# category: own',
				'# owner: shell-core',
				'# reason: add fork author copyright line under MIT',
				'# link: none',
				'# cause: none',
				`# pin: ${pinText}`,
				'# contract-tests: none',
				'--- a/LICENSE',
				'+++ b/LICENSE',
				'@@ -1,5 +1,6 @@',
				' The MIT License (MIT)',
				' ',
				' Copyright (c) 2016-2026 Upstream Author',
				`+${notice}`,
				' ',
				' Permission is hereby granted, free of charge...',
				''
			].join('\n'),
			'utf8'
		);

		expect(
			runSync({ patchesDir, resolution, config, type, out: silentOutput('load'), fresh: true, dryRun: false, verbose: false }).exitCode
		).toBe(0);
		const clean = runVerify({ patchesDir, resolution, config, type });
		expect(clean.findings).toEqual([]);

		// 3. Running save over the extensionless LICENSE modify patch also respects the document exemption.
		const saved = runSave({
			patchesDir,
			resolution,
			config,
			type,
			out: silentOutput('save'),
			paths: [],
			commit: false,
			message: null,
			verbose: false,
			allowNewFile: []
		});
		expect(saved.exitCode).toBe(0);

		// 4. Dropping the upstream copyright line fails verify with LICENSE-SURFACE.
		writeFileSync(
			licensePatchPath,
			[
				'# codkit-patch: 2',
				'# id: CK-shell-920',
				'# type: modify',
				'# category: own',
				'# owner: shell-core',
				'# reason: test dropped upstream notice',
				'# link: none',
				'# cause: none',
				`# pin: ${pinText}`,
				'# contract-tests: none',
				'--- a/LICENSE',
				'+++ b/LICENSE',
				'@@ -1,5 +1,5 @@',
				' The MIT License (MIT)',
				' ',
				'-Copyright (c) 2016-2026 Upstream Author',
				`+${notice}`,
				' ',
				' Permission is hereby granted, free of charge...',
				''
			].join('\n'),
			'utf8'
		);
		const dropped = runVerify({ patchesDir, resolution, config, type });
		expect(dropped.findings.some((f) => f.code === 'LICENSE-SURFACE' && f.message.includes('dropped upstream copyright line'))).toBe(true);
	});
});
