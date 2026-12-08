/** @scope spec://codkit/modules/codkit/PROP-007#CLI-GLOBAL-FLAGS */
// Upstream mirror/local source resolution and validation for `--upstream-local`
// and `--upstream-mirror` (PROP-007 ##CLI-GLOBAL-FLAGS, ##CMD-CLONE).

import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { GlobalFlags } from './command.ts';
import type { CodkitConfig } from './configFile.ts';
import { ckError } from './messages.ts';

export type UpstreamSourceOrigin = 'flag' | 'env' | 'local-config';

export type UpstreamSource =
	| {
			readonly kind: 'local';
			readonly path: string;
			readonly source: UpstreamSourceOrigin;
	  }
	| {
			readonly kind: 'mirror';
			readonly url: string;
			readonly host: string;
			readonly source: UpstreamSourceOrigin;
	  };

/**
 * Public code-hosting domains refused by `--upstream-mirror` so that a
 * private corporate mirror setting can never silently point at public upstream.
 */
export const PUBLIC_UPSTREAM_HOSTS: readonly string[] = [
	'github.com',
	'githubusercontent.com',
	'gitlab.com',
	'bitbucket.org',
	'dev.azure.com',
	'visualstudio.com'
];

const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const ALLOWED_MIRROR_SCHEMES = /^(?:https?|ssh|git):\/\//i;
const SCP_STYLE = /^(?:([^@/\s]+)@)?([a-zA-Z0-9.-]+):(.+)$/;
const WINDOWS_DRIVE = /^[a-zA-Z]:[\\/]/;

/** True when `host` equals or is a subdomain of a blocked public upstream host. */
export function isPublicUpstreamHost(host: string): boolean {
	const normalized = host.trim().toLowerCase().replace(/\.+$/, '');
	if (normalized === '') return false;
	return PUBLIC_UPSTREAM_HOSTS.some((blocked) => normalized === blocked || normalized.endsWith(`.${blocked}`));
}

/** Validate a local upstream mirror directory path; refuses any network URL. */
export function validateUpstreamLocal(
	raw: string,
	baseDir: string = process.cwd(),
	options: { readonly checkExists?: boolean } = {}
): string {
	const trimmed = raw.trim();
	if (trimmed === '') {
		throw ckError('CONFIG', '--upstream-local needs a non-empty local directory path', 'pass --upstream-local /path/to/upstream.git');
	}
	if (URL_SCHEME.test(trimmed) || (!WINDOWS_DRIVE.test(trimmed) && SCP_STYLE.test(trimmed))) {
		throw ckError(
			'NET-FORBIDDEN',
			`--upstream-local takes only a local directory path, not a URL: ${trimmed}`,
			'pass a local directory or bare repository path, or use --upstream-mirror <url> for a private network mirror'
		);
	}
	const absolute = resolve(baseDir, trimmed);
	if (options.checkExists !== false) {
		assertUpstreamLocalExists(absolute);
	}
	return absolute;
}

/** Verify that a resolved local upstream mirror path exists as a directory on disk. */
export function assertUpstreamLocalExists(absolute: string): void {
	if (!existsSync(absolute) || !statSync(absolute).isDirectory()) {
		throw ckError(
			'NOT-A-REPO',
			`upstream local mirror does not exist or is not a directory: ${absolute}`,
			'point --upstream-local at an existing local bare repository or clone directory'
		);
	}
}

/** Validate a private corporate mirror URL; refuses local paths and public upstream hosts. */
export function validateUpstreamMirror(raw: string): { readonly url: string; readonly host: string } {
	const trimmed = raw.trim();
	if (trimmed === '') {
		throw ckError('CONFIG', '--upstream-mirror needs a corporate mirror URL', 'pass --upstream-mirror https://git.corp.local/mirror.git');
	}
	if (/^file:\/\//i.test(trimmed)) {
		throw ckError(
			'CONFIG',
			`--upstream-mirror expects a network mirror URL, not a file:// path: ${trimmed}`,
			'use --upstream-local <path> for a local mirror directory'
		);
	}
	let host = '';
	if (ALLOWED_MIRROR_SCHEMES.test(trimmed)) {
		let parsed: URL;
		try {
			parsed = new URL(trimmed);
		} catch {
			throw ckError('CONFIG', `invalid --upstream-mirror URL: ${trimmed}`, 'pass a valid https://, http://, ssh://, or git:// URL');
		}
		host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
	} else if (!WINDOWS_DRIVE.test(trimmed) && !URL_SCHEME.test(trimmed)) {
		const scp = SCP_STYLE.exec(trimmed);
		if (scp !== null && scp[2] !== undefined) {
			host = scp[2].toLowerCase();
		} else {
			throw ckError(
				'CONFIG',
				`--upstream-mirror expects a corporate mirror URL, not a local path: ${trimmed}`,
				'use --upstream-local <path> for a local directory, or pass a full mirror URL'
			);
		}
	} else {
		throw ckError(
			'CONFIG',
			`unsupported URL scheme in --upstream-mirror: ${trimmed}`,
			'use https://, http://, ssh://, git://, or user@host:path'
		);
	}
	if (host === '') {
		throw ckError('CONFIG', `--upstream-mirror URL has no host: ${trimmed}`, 'pass a valid corporate mirror URL');
	}
	if (isPublicUpstreamHost(host)) {
		throw ckError(
			'NET-FORBIDDEN',
			`--upstream-mirror refuses public upstream host "${host}": ${trimmed}`,
			'point --upstream-mirror at your private corporate mirror, never at a public upstream host'
		);
	}
	return { url: trimmed, host };
}

/**
 * Resolve the active upstream source override across CLI flags, environment
 * variables (`CODKIT_UPSTREAM_LOCAL` / `CODKIT_UPSTREAM_MIRROR`), and
 * `codkit.local.json` (`upstreamLocal` / `upstreamMirror`).
 */
export function resolveUpstreamSource(options: {
	readonly flags: GlobalFlags;
	readonly env: NodeJS.ProcessEnv;
	readonly config: CodkitConfig | null;
	readonly cwd?: string;
	readonly patchesDir?: string;
}): UpstreamSource | null {
	const { flags, env, config } = options;
	const cwd = options.cwd ?? process.cwd();
	const picked = selectRawSource(flags, env, config);
	if (picked === null) return null;

	if (picked.kind === 'mirror') {
		const validated = validateUpstreamMirror(picked.raw);
		if (picked.source === 'flag' && (flags.offline === true || flags.ci)) {
			const mode = flags.offline === true ? '--offline' : '--ci';
			throw ckError(
				'NET-FORBIDDEN',
				`--upstream-mirror needs the network to reach ${validated.url}, which ${mode} forbids`,
				'use --upstream-local <path> for offline cloning from a local mirror directory, or drop --offline/--ci'
			);
		}
		return { kind: 'mirror', url: validated.url, host: validated.host, source: picked.source };
	}

	const baseDir =
		picked.source === 'local-config' && options.patchesDir !== undefined && options.patchesDir !== '' ? options.patchesDir : cwd;
	const path = validateUpstreamLocal(picked.raw, baseDir, { checkExists: picked.source === 'flag' });
	return { kind: 'local', path, source: picked.source };
}

let externalHttpFenceActive = false;

/** Toggle the process-wide external HTTP fence for spawned build/CI child commands. */
export function useExternalHttpFence(active: boolean): void {
	externalHttpFenceActive = active;
}

/** Whether the process-wide external HTTP fence is active (`--offline`, `--upstream-local`, or `--upstream-mirror`). */
export function isExternalHttpFencedActive(): boolean {
	return externalHttpFenceActive;
}

/**
 * True when external HTTP fetches (e.g. packaging inputs, bundle archives,
 * build/CI scripts) must stay inside the offline fence.
 */
export function isExternalHttpFenced(flags: GlobalFlags, upstream: UpstreamSource | null): boolean {
	return flags.ci || flags.offline === true || upstream !== null;
}

type RawPicked = {
	readonly kind: 'local' | 'mirror';
	readonly raw: string;
	readonly source: UpstreamSourceOrigin;
};

function selectRawSource(flags: GlobalFlags, env: NodeJS.ProcessEnv, config: CodkitConfig | null): RawPicked | null {
	const flagLocal = nonEmpty(flags.upstreamLocal);
	const flagMirror = nonEmpty(flags.upstreamMirror);
	if (flagLocal !== null && flagMirror !== null) {
		throw ckError('CONFIG', 'cannot combine --upstream-local and --upstream-mirror', 'pass only one upstream source flag');
	}
	if (flagLocal !== null) return { kind: 'local', raw: flagLocal, source: 'flag' };
	if (flagMirror !== null) return { kind: 'mirror', raw: flagMirror, source: 'flag' };

	const envLocal = nonEmpty(env['CODKIT_UPSTREAM_LOCAL']);
	const envMirror = nonEmpty(env['CODKIT_UPSTREAM_MIRROR']);
	if (envLocal !== null && envMirror !== null) {
		throw ckError(
			'CONFIG',
			'cannot set both CODKIT_UPSTREAM_LOCAL and CODKIT_UPSTREAM_MIRROR',
			'unset one of the two environment variables'
		);
	}
	if (envLocal !== null) return { kind: 'local', raw: envLocal, source: 'env' };
	if (envMirror !== null) return { kind: 'mirror', raw: envMirror, source: 'env' };

	const cfgLocal = nonEmpty(config?.upstreamLocal);
	const cfgMirror = nonEmpty(config?.upstreamMirror);
	if (cfgLocal !== null && cfgMirror !== null) {
		throw ckError(
			'CONFIG',
			'codkit.local.json cannot set both upstreamLocal and upstreamMirror',
			'keep only one of them in codkit.local.json'
		);
	}
	if (cfgLocal !== null) return { kind: 'local', raw: cfgLocal, source: 'local-config' };
	if (cfgMirror !== null) return { kind: 'mirror', raw: cfgMirror, source: 'local-config' };
	return null;
}

function nonEmpty(value: string | null | undefined): string | null {
	if (value === undefined || value === null) return null;
	const trimmed = value.trim();
	return trimmed === '' ? null : trimmed;
}
