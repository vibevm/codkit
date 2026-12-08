/** @scope spec://codkit/modules/codkit/PROP-007#CLI-GLOBAL-FLAGS */
// Unit tests for --upstream-local and --upstream-mirror resolution and validation.

import { afterAll, describe, expect, it } from 'vitest';
import type { GlobalFlags } from '../../src/lib/command.ts';
import type { CodkitConfig } from '../../src/lib/configFile.ts';
import {
	isExternalHttpFenced,
	isPublicUpstreamHost,
	resolveUpstreamSource,
	validateUpstreamLocal,
	validateUpstreamMirror
} from '../../src/lib/upstreamSource.ts';
import { cleanupTempRoots, makeTempRoot } from '../support/tmp.ts';

afterAll(cleanupTempRoots);

const BASE_FLAGS: GlobalFlags = {
	forkDir: null,
	patchesDir: null,
	json: false,
	ci: false,
	verbose: false
};

describe('isPublicUpstreamHost', () => {
	it('blocks known public upstream domains and their subdomains', () => {
		expect(isPublicUpstreamHost('github.com')).toBe(true);
		expect(isPublicUpstreamHost('API.GITHUB.COM')).toBe(true);
		expect(isPublicUpstreamHost('raw.githubusercontent.com')).toBe(true);
		expect(isPublicUpstreamHost('gitlab.com')).toBe(true);
		expect(isPublicUpstreamHost('bitbucket.org')).toBe(true);
		expect(isPublicUpstreamHost('dev.azure.com')).toBe(true);
		expect(isPublicUpstreamHost('corp.visualstudio.com')).toBe(true);
	});

	it('allows private corporate mirror hosts', () => {
		expect(isPublicUpstreamHost('git.corp.local')).toBe(false);
		expect(isPublicUpstreamHost('mirror.internal.example')).toBe(false);
		expect(isPublicUpstreamHost('notgithub.com')).toBe(false);
	});
});

describe('validateUpstreamLocal', () => {
	it('accepts an existing local directory', () => {
		const dir = makeTempRoot('upstream-local-ok');
		expect(validateUpstreamLocal(dir)).toBe(dir);
	});

	it('refuses URLs and SCP syntax with CK-E-NET-FORBIDDEN', () => {
		expect(() => validateUpstreamLocal('https://github.com/org/repo.git')).toThrowError(/only a local directory path/);
		expect(() => validateUpstreamLocal('file:///srv/git/upstream.git')).toThrowError(/only a local directory path/);
		expect(() => validateUpstreamLocal('git@git.corp.local:org/repo.git')).toThrowError(/only a local directory path/);
	});

	it('refuses missing directories when checkExists is true', () => {
		expect(() => validateUpstreamLocal('/nonexistent/codkit/upstream-mirror-path')).toThrowError(/does not exist/);
		expect(validateUpstreamLocal('/nonexistent/codkit/upstream-mirror-path', '/', { checkExists: false })).toBe(
			'/nonexistent/codkit/upstream-mirror-path'
		);
	});
});

describe('validateUpstreamMirror', () => {
	it('accepts corporate https, ssh, git, and SCP mirror URLs', () => {
		expect(validateUpstreamMirror('https://git.corp.local/org/repo.git')).toEqual({
			url: 'https://git.corp.local/org/repo.git',
			host: 'git.corp.local'
		});
		expect(validateUpstreamMirror('ssh://git@mirror.internal:2222/repo.git')).toEqual({
			url: 'ssh://git@mirror.internal:2222/repo.git',
			host: 'mirror.internal'
		});
		expect(validateUpstreamMirror('git@git.corp.local:org/repo.git')).toEqual({
			url: 'git@git.corp.local:org/repo.git',
			host: 'git.corp.local'
		});
	});

	it('refuses public upstream hosts with CK-E-NET-FORBIDDEN', () => {
		expect(() => validateUpstreamMirror('https://github.com/org/repo.git')).toThrowError(/refuses public upstream host/);
		expect(() => validateUpstreamMirror('git@github.com:org/repo.git')).toThrowError(/refuses public upstream host/);
		expect(() => validateUpstreamMirror('https://raw.githubusercontent.com/org/repo.git')).toThrowError(/refuses public upstream host/);
		expect(() => validateUpstreamMirror('https://gitlab.com/org/repo.git')).toThrowError(/refuses public upstream host/);
	});

	it('refuses local paths and file:// URLs with CK-E-CONFIG', () => {
		expect(() => validateUpstreamMirror('file:///srv/git/repo.git')).toThrowError(/not a file:\/\/ path/);
		expect(() => validateUpstreamMirror('/srv/git/repo.git')).toThrowError(/not a local path/);
	});
});

describe('resolveUpstreamSource', () => {
	it('applies flag > env > local-config precedence and enforces mutual exclusion', () => {
		const localA = makeTempRoot('upstream-prec-a');
		const localB = makeTempRoot('upstream-prec-b');
		const cfg = { upstreamLocal: localB } as CodkitConfig;

		expect(
			resolveUpstreamSource({
				flags: { ...BASE_FLAGS, upstreamLocal: localA },
				env: { CODKIT_UPSTREAM_MIRROR: 'https://git.corp.local/repo.git' },
				config: cfg
			})
		).toEqual({ kind: 'local', path: localA, source: 'flag' });

		expect(
			resolveUpstreamSource({
				flags: BASE_FLAGS,
				env: { CODKIT_UPSTREAM_MIRROR: 'https://git.corp.local/repo.git' },
				config: cfg
			})
		).toEqual({ kind: 'mirror', url: 'https://git.corp.local/repo.git', host: 'git.corp.local', source: 'env' });

		expect(
			resolveUpstreamSource({
				flags: BASE_FLAGS,
				env: {},
				config: cfg
			})
		).toEqual({ kind: 'local', path: localB, source: 'local-config' });

		expect(() =>
			resolveUpstreamSource({
				flags: { ...BASE_FLAGS, upstreamLocal: localA, upstreamMirror: 'https://git.corp.local/repo.git' },
				env: {},
				config: null
			})
		).toThrowError(/cannot combine --upstream-local and --upstream-mirror/);
	});

	it('allows --offline with --upstream-local and refuses --offline with explicit --upstream-mirror', () => {
		const localDir = makeTempRoot('upstream-offline-ok');
		const resolved = resolveUpstreamSource({
			flags: { ...BASE_FLAGS, offline: true, upstreamLocal: localDir },
			env: {},
			config: null
		});
		expect(resolved).toEqual({ kind: 'local', path: localDir, source: 'flag' });
		expect(isExternalHttpFenced({ ...BASE_FLAGS, offline: true }, resolved)).toBe(true);
		expect(isExternalHttpFenced(BASE_FLAGS, resolved)).toBe(true);

		expect(() =>
			resolveUpstreamSource({
				flags: { ...BASE_FLAGS, offline: true, upstreamMirror: 'https://git.corp.local/repo.git' },
				env: {},
				config: null
			})
		).toThrowError(/--offline forbids/);
	});
});
