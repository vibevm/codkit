/** @scope spec://codkit/modules/codkit/PROP-007#CLI-GLOBAL-FLAGS */
// End to end: global --offline flag, CODKIT_OFFLINE env, and ~/.codkit/settings.json#offline.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { OFFLINE_FENCE } from '../../src/lib/packageInputs.ts';
import { makeCliFixture } from '../support/cliFixture.ts';
import { cleanupTempRoots, makeTempRoot } from '../support/tmp.ts';

afterAll(cleanupTempRoots);

describe('global --offline mode', () => {
	it('refuses clone, load --clone-if-missing, and remote publish via flag, env, and settings while allowing local load', () => {
		const fixture = makeCliFixture('offline-mode');
		const missingFork = join(makeTempRoot('offline-missing-fork'), 'absent-tree');
		const home = makeTempRoot('offline-home');

		// 1. CLI --offline refuses clone before touching git or source.
		const cloneFlag = fixture.json(['--offline', 'clone', '--fork-dir', missingFork], { HOME: home });
		expect(cloneFlag.run.status).toBe(2);
		expect(cloneFlag.envelope.errors[0]).toMatchObject({ code: 'CK-E-NET-FORBIDDEN' });

		// 2. CODKIT_OFFLINE=1 refuses clone and load --clone-if-missing.
		const cloneEnv = fixture.json(['clone', '--fork-dir', missingFork], { HOME: home, CODKIT_OFFLINE: '1' });
		expect(cloneEnv.run.status).toBe(2);
		expect(cloneEnv.envelope.errors[0]).toMatchObject({ code: 'CK-E-NET-FORBIDDEN' });

		const loadCloneEnv = fixture.json(['load', '--clone-if-missing', '--fork-dir', missingFork], { HOME: home, CODKIT_OFFLINE: '1' });
		expect(loadCloneEnv.run.status).toBe(2);
		expect(loadCloneEnv.envelope.errors[0]).toMatchObject({ code: 'CK-E-NET-FORBIDDEN' });

		// 3. --offline refuses remote publish before ls-remote.
		const publishRemote = fixture.json(['--offline', 'publish', 'HEAD', '--yes-i-am-publish-bot'], { HOME: home });
		expect(publishRemote.run.status).toBe(2);
		expect(publishRemote.envelope.errors[0]).toMatchObject({ code: 'CK-E-NET-FORBIDDEN' });

		// 4. ~/.codkit/settings.json {"offline": true} also activates offline mode, even with explicit root flags.
		mkdirSync(join(home, '.codkit'), { recursive: true });
		writeFileSync(join(home, '.codkit', 'settings.json'), `${JSON.stringify({ codkitSettings: 1, offline: true })}\n`, 'utf8');
		const cloneSettings = fixture.json(['clone', '--fork-dir', missingFork], { HOME: home });
		expect(cloneSettings.run.status).toBe(2);
		expect(cloneSettings.envelope.errors[0]).toMatchObject({ code: 'CK-E-NET-FORBIDDEN' });

		// 5. Local load works cleanly under --offline.
		const loaded = fixture.json(['--offline', 'load'], { HOME: home });
		expect(loaded.run.status, loaded.run.stderr).toBe(0);
		expect(loaded.envelope.errors).toEqual([]);
	});

	it('includes pnpm and npm offline guards in OFFLINE_FENCE', () => {
		expect(OFFLINE_FENCE['CODKIT_OFFLINE']).toBe('1');
		expect(OFFLINE_FENCE['npm_config_offline']).toBe('true');
		expect(OFFLINE_FENCE['pnpm_config_offline']).toBe('true');
		expect(OFFLINE_FENCE['pnpm_config_pm_on_fail']).toBe('ignore');
	});

	it('clones and loads offline from --upstream-local while refusing public hosts and conflicting --from', () => {
		const fixture = makeCliFixture('upstream-isolation');
		const home = makeTempRoot('upstream-isolation-home');

		// 1. --offline + --upstream-local clones purely via local filesystem transport.
		const localCloneTarget = join(makeTempRoot('upstream-local-clone'), 'fork');
		const cloned = fixture.json(['--offline', '--upstream-local', fixture.upstream.dir, 'clone', '--fork-dir', localCloneTarget], {
			HOME: home
		});
		expect(cloned.run.status, cloned.run.stderr).toBe(0);
		expect(cloned.envelope.errors).toEqual([]);
		expect(cloned.envelope.data['outcome']).toBe('cloned');

		// 2. --offline + --upstream-local works with load --clone-if-missing too.
		const localLoadTarget = join(makeTempRoot('upstream-local-load'), 'fork');
		const loaded = fixture.json(
			['--offline', '--upstream-local', fixture.upstream.dir, 'load', '--clone-if-missing', '--fork-dir', localLoadTarget],
			{ HOME: home }
		);
		expect(loaded.run.status, loaded.run.stderr).toBe(0);
		expect(loaded.envelope.errors).toEqual([]);

		// 3. --upstream-local refuses any network URL.
		const localUrl = fixture.json(['--upstream-local', 'https://github.com/org/repo.git', 'clone', '--fork-dir', localCloneTarget], {
			HOME: home
		});
		expect(localUrl.run.status).toBe(2);
		expect(localUrl.envelope.errors[0]).toMatchObject({ code: 'CK-E-NET-FORBIDDEN' });

		// 4. --upstream-mirror refuses public upstream hosts (github.com, etc.).
		const publicMirror = fixture.json(['--upstream-mirror', 'https://github.com/org/repo.git', 'clone', '--fork-dir', localCloneTarget], {
			HOME: home
		});
		expect(publicMirror.run.status).toBe(2);
		expect(publicMirror.envelope.errors[0]).toMatchObject({ code: 'CK-E-NET-FORBIDDEN' });

		// 5. --offline + explicit --upstream-mirror refuses with CK-E-NET-FORBIDDEN.
		const offlineMirror = fixture.json(
			['--offline', '--upstream-mirror', 'https://git.corp.local/org/repo.git', 'clone', '--fork-dir', localCloneTarget],
			{ HOME: home }
		);
		expect(offlineMirror.run.status).toBe(2);
		expect(offlineMirror.envelope.errors[0]).toMatchObject({ code: 'CK-E-NET-FORBIDDEN' });

		// 6. Combining --upstream-local with clone --from refuses with CK-E-CONFIG.
		const conflictFrom = fixture.json(
			['--upstream-local', fixture.upstream.dir, 'clone', '--from', 'https://github.com/org/repo.git', '--fork-dir', localCloneTarget],
			{ HOME: home }
		);
		expect(conflictFrom.run.status).toBe(2);
		expect(conflictFrom.envelope.errors[0]).toMatchObject({ code: 'CK-E-CONFIG' });

		// 7. codkit.local.json upstreamLocal clones offline without --from or publishRemoteUrl.
		writeFileSync(
			fixture.patchesPath('codkit.local.json'),
			`${JSON.stringify({ upstreamLocal: fixture.upstream.dir }, null, 2)}\n`,
			'utf8'
		);
		const configLocalTarget = join(makeTempRoot('upstream-local-cfg'), 'fork');
		const clonedFromCfg = fixture.json(['--offline', 'clone', '--fork-dir', configLocalTarget], { HOME: home });
		expect(clonedFromCfg.run.status, clonedFromCfg.run.stderr).toBe(0);
		expect(clonedFromCfg.envelope.data['outcome']).toBe('cloned');

		// 8. codkit.local.json upstreamMirror keeps non-clone --offline commands working, but refuses --offline clone.
		writeFileSync(
			fixture.patchesPath('codkit.local.json'),
			`${JSON.stringify({ upstreamMirror: 'https://git.corp.local/org/repo.git' }, null, 2)}\n`,
			'utf8'
		);
		const offlineLoadWithMirrorCfg = fixture.json(['--offline', 'load'], { HOME: home });
		expect(offlineLoadWithMirrorCfg.run.status, offlineLoadWithMirrorCfg.run.stderr).toBe(0);

		const offlineCloneWithMirrorCfg = fixture.json(
			['--offline', 'clone', '--fork-dir', join(makeTempRoot('upstream-mirror-offline'), 'fork')],
			{ HOME: home }
		);
		expect(offlineCloneWithMirrorCfg.run.status).toBe(2);
		expect(offlineCloneWithMirrorCfg.envelope.errors[0]).toMatchObject({ code: 'CK-E-NET-FORBIDDEN' });
	});
});
