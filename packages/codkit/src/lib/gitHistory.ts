/** @scope spec://codkit/modules/codkit/PROP-008#root */
// Build deterministic objects in one Git process. The private import branch is
// reset before the import finishes: no ref, index or working file is changed.
// Blobs are read the same way, a few hundred per Git process; the engine and
// publish both take that reader from here, below the two of them, so no engine
// module imports the publish layer for it.

import { randomUUID } from 'node:crypto';
import { gitOk, runGitBytes } from './gitx.ts';
import { ckError } from './messages.ts';

export type HistoryChange =
	| { readonly path: string; readonly mode: string; readonly bytes: Uint8Array }
	| { readonly path: string; readonly mode: '160000'; readonly oid: string }
	| { readonly path: string; readonly remove: true };

export type HistoryCommit = { readonly message: string; readonly changes: readonly HistoryChange[] };
export type TreeEntry = { readonly mode: string; readonly oid: string };

const BLOBS_PER_CALL = 500;
const BLOB_BUFFER = 1024 * 1024 * 1024;

/** Blobs of the object database, read through `cat-file --batch`, a few hundred per git process. */
export function readBlobs(treeDir: string, shas: readonly string[]): ReadonlyMap<string, Uint8Array> {
	const unique = [...new Set(shas)];
	const blobs = new Map<string, Uint8Array>();
	for (let index = 0; index < unique.length; index += BLOBS_PER_CALL) {
		const chunk = unique.slice(index, index + BLOBS_PER_CALL);
		const result = runGitBytes({ args: ['cat-file', '--batch'], cwd: treeDir, input: `${chunk.join('\n')}\n`, maxBuffer: BLOB_BUFFER });
		if (result.status !== 0) throw ckError('CONFIG', `cannot read the delivered blobs: ${firstLine(result.stderr)}`);
		const out = Buffer.from(result.stdout.buffer, result.stdout.byteOffset, result.stdout.byteLength);
		let at = 0;
		for (const sha of chunk) {
			const eol = out.indexOf(0x0a, at);
			const header = out.toString('utf8', at, eol === -1 ? out.length : eol).split(' ');
			const size = Number.parseInt(header[2] ?? '', 10);
			if (eol === -1 || header[0] !== sha || header[1] !== 'blob' || !Number.isInteger(size)) {
				throw ckError('CONFIG', `cannot read the delivered blob ${sha}: ${header.join(' ')}`);
			}
			blobs.set(sha, new Uint8Array(out.subarray(eol + 1, eol + 1 + size)));
			at = eol + 1 + size + 1;
		}
	}
	return blobs;
}

/** One NUL-delimited listing, including directories, independent of path quoting. */
export function readTreeEntries(treeDir: string, ref: string): ReadonlyMap<string, TreeEntry> {
	const listed = gitOk(
		{ args: ['ls-tree', '-r', '-t', '-z', '--full-tree', ref], cwd: treeDir },
		{ code: 'ARTIFACT-BROKEN', message: `cannot read the tree of ${ref}` }
	).stdout;
	const entries = new Map<string, TreeEntry>();
	for (const record of listed.split('\0')) {
		if (record === '') continue;
		const tab = record.indexOf('\t');
		const [mode, , oid] = record.slice(0, tab).split(' ');
		if (tab < 0 || mode === undefined || oid === undefined) throw ckError('INTERNAL', 'invalid git ls-tree record');
		entries.set(record.slice(tab + 1), { mode, oid });
	}
	return entries;
}

/** Return every commit id, with the same bytes as successive commit-tree -m calls. */
export function writeHistory(options: {
	readonly treeDir: string;
	readonly parent: string;
	readonly dateIso: string;
	readonly authorName: string;
	readonly authorEmail: string;
	readonly commits: readonly HistoryCommit[];
}): readonly string[] {
	if (options.commits.length === 0) return [];
	if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(options.parent)) throw ckError('INTERNAL', 'invalid generated history parent');
	const seconds = Date.parse(options.dateIso) / 1000;
	const zone = /(?:([+-]\d\d):(\d\d)|Z)$/.exec(options.dateIso);
	if (!Number.isInteger(seconds) || zone === null || /[\r\n\0<>]/.test(options.authorName + options.authorEmail)) {
		throw ckError('INTERNAL', 'invalid generated commit identity or date');
	}
	const offset = zone[1] === undefined ? '+0000' : `${zone[1]}${zone[2] ?? ''}`;
	const identity = `${options.authorName} <${options.authorEmail}> ${seconds} ${offset}`;
	const ref = `refs/codkit/import/${randomUUID()}`;
	const chunks: Uint8Array[] = [];
	const line = (text: string): void => {
		chunks.push(Buffer.from(`${text}\n`, 'utf8'));
	};
	const data = (bytes: Uint8Array): void => {
		line(`data ${bytes.byteLength}`);
		chunks.push(bytes);
		line('');
	};
	options.commits.forEach((commit, index) => {
		line(`commit ${ref}`);
		line(`mark :${index + 1}`);
		line(`author ${identity}`);
		line(`committer ${identity}`);
		data(Buffer.from(commit.message.endsWith('\n') ? commit.message : `${commit.message}\n`, 'utf8'));
		line(`from ${index === 0 ? options.parent : `:${index}`}`);
		for (const change of commit.changes) {
			const path = quotePath(change.path);
			if ('remove' in change) line(`D ${path}`);
			else if ('oid' in change) {
				if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(change.oid)) {
					throw ckError('ARTIFACT-BROKEN', `invalid gitlink commit oid ${change.oid}`);
				}
				line(`M 160000 ${change.oid} ${path}`);
			} else {
				if (!/^(100644|100755|120000)$/.test(change.mode)) throw ckError('ARTIFACT-BROKEN', `unsupported file mode ${change.mode}`);
				line(`M ${change.mode} inline ${path}`);
				data(change.bytes);
			}
		}
		line('');
	});
	options.commits.forEach((_, index) => line(`get-mark :${index + 1}`));
	line(`reset ${ref}`);
	line('');
	line('done');
	const result = gitOk(
		{
			args: ['fast-import', '--quiet', '--done', '--date-format=raw'],
			cwd: options.treeDir,
			input: Buffer.concat(chunks)
		},
		{ code: 'ARTIFACT-BROKEN', message: 'cannot write the generated history' }
	);
	const commits = result.stdout.trim().split('\n');
	if (commits.length !== options.commits.length || commits.some((sha) => !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha))) {
		throw ckError('INTERNAL', 'git fast-import did not return every generated commit');
	}
	return commits;
}

/** Git C quoting, including byte escapes that JSON's Unicode quoting cannot express. */
function quotePath(path: string): string {
	if (path === '' || path.includes('\0') || path.split('/').some((part) => part === '' || part === '.' || part === '..')) {
		throw ckError('ARTIFACT-BROKEN', `invalid generated path ${JSON.stringify(path)}`);
	}
	let quoted = '"';
	for (const byte of Buffer.from(path, 'utf8')) {
		if (byte === 34 || byte === 92) quoted += `\\${String.fromCharCode(byte)}`;
		else if (byte < 32 || byte >= 127) quoted += `\\${byte.toString(8).padStart(3, '0')}`;
		else quoted += String.fromCharCode(byte);
	}
	return `${quoted}"`;
}

function firstLine(text: string): string {
	return text.trim().split('\n')[0] ?? '';
}
