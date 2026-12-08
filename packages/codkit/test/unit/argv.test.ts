import { describe, expect, it } from 'vitest';
import { parseArgv } from '../../src/lib/argv.ts';

describe('root flags', () => {
	it('accepts both root flags before or after the command', () => {
		const parsed = parseArgv(['--patches-dir', 'patches', 'where', '--fork-dir=fork']);
		expect(parsed).toEqual({
			ok: true,
			value: {
				flags: { patchesDir: 'patches', forkDir: 'fork', json: false, ci: false, verbose: false },
				commandFlags: new Map(),
				positional: ['where']
			}
		});
	});

	it('reports a missing patches-dir value as usage failure', () => {
		expect(parseArgv(['where', '--patches-dir'])).toEqual({
			ok: false,
			problem: { error: 'flag --patches-dir needs a path', hint: 'usage: --patches-dir <path>' }
		});
	});

	it('accepts --offline before or after the command and refuses an inline value', () => {
		expect(parseArgv(['--offline', 'load'])).toEqual({
			ok: true,
			value: {
				flags: { patchesDir: null, forkDir: null, json: false, ci: false, offline: true, verbose: false },
				commandFlags: new Map(),
				positional: ['load']
			}
		});
		expect(parseArgv(['load', '--offline=1'])).toEqual({
			ok: false,
			problem: { error: 'flag --offline takes no value', hint: 'pass --offline on its own' }
		});
	});

	it('accepts --upstream-local and --upstream-mirror in spaced and inline forms', () => {
		expect(parseArgv(['--upstream-local', '/srv/git/upstream.git', 'clone'])).toEqual({
			ok: true,
			value: {
				flags: {
					patchesDir: null,
					forkDir: null,
					json: false,
					ci: false,
					verbose: false,
					upstreamLocal: '/srv/git/upstream.git'
				},
				commandFlags: new Map(),
				positional: ['clone']
			}
		});
		expect(parseArgv(['clone', '--upstream-mirror=https://git.corp.local/repo.git'])).toEqual({
			ok: true,
			value: {
				flags: {
					patchesDir: null,
					forkDir: null,
					json: false,
					ci: false,
					verbose: false,
					upstreamMirror: 'https://git.corp.local/repo.git'
				},
				commandFlags: new Map(),
				positional: ['clone']
			}
		});
		expect(parseArgv(['clone', '--upstream-local'])).toEqual({
			ok: false,
			problem: { error: 'flag --upstream-local needs a path', hint: 'usage: --upstream-local <path>' }
		});
		expect(parseArgv(['clone', '--upstream-mirror'])).toEqual({
			ok: false,
			problem: { error: 'flag --upstream-mirror needs a URL', hint: 'usage: --upstream-mirror <url>' }
		});
	});
});
