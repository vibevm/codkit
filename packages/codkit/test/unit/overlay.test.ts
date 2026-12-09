// config-overlay: schema, variables, operations, dev channel (PROP-005 sec. 5).

import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
	applyOperations,
	devChannelIgnoreWarning,
	parseOverlay,
	resolveVar,
	serializeOverlay,
	writeDevChannel
} from '../../src/lib/layers/overlay.ts';
import type { Overlay, OverlayVarContext } from '../../src/lib/layers/overlay.ts';
import { runGit } from '../../src/lib/gitx.ts';
import { isCkError } from '../../src/lib/messages.ts';
import { cleanupTempRoots, makeTempRoot } from '../support/tmp.ts';
import { projectType as stubProjectType } from '../fixtures/stubType.ts';

const ARTIFACT = 'delta/overlays/manifest.json.overlay.json';

/** The valid sample of PROP-005 ##overlay-valid-sample, transcribed. */
const VALID = {
	codkitOverlay: 2,
	id: 'CK-product-001',
	target: 'manifest.json',
	type: 'modify',
	category: 'own',
	owner: 'product',
	reason: 'patchset branding: product name fields',
	link: 'none',
	cause: 'none',
	pin: '1.135.0@08d4889f9ec4a1685d257b9b95de036c8e1ce1e5',
	contractTests: ['patchset.guard.product-name'],
	operations: [
		{ op: 'set', path: ['displayName'], value: 'PatchSet', expectUpstream: 'Code - OSS' },
		{ op: 'set', path: ['patchsetUpstreamPin'], value: { $var: 'pin.tag' }, expectUpstream: { $absent: true } }
	]
};

const CONTEXT: OverlayVarContext = {
	pinTag: '1.135.0',
	pinSha: '08d4889f9ec4a1685d257b9b95de036c8e1ce1e5',
	pinDate: '2026-08-25',
	patchSetCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
	buildDate: '2026-08-25'
};

function withOperations(operations: unknown): unknown {
	return { ...VALID, operations };
}

function codeOf(run: () => unknown): { code: string; message: string; file?: string } {
	try {
		run();
	} catch (error) {
		if (isCkError(error)) {
			return { code: error.code, message: error.message, ...(error.file === undefined ? {} : { file: error.file }) };
		}
		throw error;
	}
	throw new Error('expected the call to fail');
}

afterAll(() => {
	cleanupTempRoots();
});

describe('overlay schema', () => {
	it('accepts the sample of the spec', () => {
		const overlay = parseOverlay(VALID, ARTIFACT);
		expect(overlay.id).toBe('CK-product-001');
		expect(overlay.operations.length).toBe(2);
		expect(overlay.artifactPath).toBe(ARTIFACT);
	});

	it('requires an explicit JSONC or YAML format and keeps it in canonical metadata', () => {
		const overlay = parseOverlay({ ...VALID, format: 'jsonc' }, ARTIFACT);
		const { artifactPath, ...document } = overlay;
		expect(artifactPath).toBe(ARTIFACT);
		expect(serializeOverlay(document)).toContain('"format": "jsonc"');
		const yamlOverlay = parseOverlay({ ...VALID, format: 'yaml' }, ARTIFACT);
		const { artifactPath: yamlArtifact, ...yamlDocument } = yamlOverlay;
		expect(yamlArtifact).toBe(ARTIFACT);
		expect(serializeOverlay(yamlDocument)).toContain('"format": "yaml"');
		expect(codeOf(() => parseOverlay({ ...VALID, format: 'json5' }, ARTIFACT)).code).toBe('OVERLAY-SCHEMA');
	});

	it('refuses an unknown operation with the wording of the spec', () => {
		const failure = codeOf(() => parseOverlay(withOperations([{ op: 'insert', path: ['displayName'], value: 'x' }]), ARTIFACT));
		expect(failure.code).toBe('OVERLAY-SCHEMA');
		expect(failure.message).toBe(
			'operations[0].op must be "set", "remove", "npm-prune", "pnpm-add", "pnpm-prune", "pnpm-prune-importer", "pnpm-update", "append" or "remove-from-array", got "insert"'
		);
		expect(failure.file).toBe(ARTIFACT);
	});

	it('requires a guard test', () => {
		const failure = codeOf(() => parseOverlay({ ...VALID, contractTests: [] }, ARTIFACT));
		expect(failure.code).toBe('OVERLAY-SCHEMA');
		expect(failure.message).toContain('contractTests');
		expect(failure.message).toContain('guard test is mandatory');
	});

	it('refuses an array index in a path', () => {
		const failure = codeOf(() => parseOverlay(withOperations([{ op: 'set', path: ['a', 0], value: 'x' }]), ARTIFACT));
		expect(failure.code).toBe('OVERLAY-SCHEMA');
		expect(failure.message).toContain('operations[0].path');
	});

	it('refuses an empty path', () => {
		const failure = codeOf(() => parseOverlay(withOperations([{ op: 'remove', path: [] }]), ARTIFACT));
		expect(failure.message).toContain('operations[0].path');
	});

	it('refuses an append without a value', () => {
		const failure = codeOf(() => parseOverlay(withOperations([{ op: 'append', path: ['builtInAddons'] }]), ARTIFACT));
		expect(failure.code).toBe('OVERLAY-SCHEMA');
		expect(failure.message).toContain('operations[0].value is required for op "append"');
	});

	it('refuses a set without a value', () => {
		const failure = codeOf(() => parseOverlay(withOperations([{ op: 'set', path: ['displayName'] }]), ARTIFACT));
		expect(failure.message).toBe('operations[0].value is required for op "set", got nothing');
	});

	it('refuses an unknown variable name', () => {
		const failure = codeOf(() => parseOverlay(withOperations([{ op: 'set', path: ['a'], value: { $var: 'pin.branch' } }]), ARTIFACT));
		expect(failure.code).toBe('OVERLAY-SCHEMA');
		expect(failure.message).toContain('operations[0].value.$var');
		expect(failure.message).toContain('pin.tag');
	});

	it('refuses a document of another schema version', () => {
		expect(codeOf(() => parseOverlay({ ...VALID, codkitOverlay: 3 }, ARTIFACT)).message).toContain('codkitOverlay must be exactly 2');
	});

	it.each(['../manifest.json', '/tmp/manifest.json', 'dir\\manifest.json'])('refuses unsafe target %j', (target) => {
		const failure = codeOf(() => parseOverlay({ ...VALID, target }, ARTIFACT));

		expect(failure.code).toBe('OVERLAY-SCHEMA');
		expect(failure.message).toContain('target');
	});
});

describe('variables', () => {
	it('resolves every documented name', () => {
		expect(resolveVar('pin.tag', CONTEXT)).toBe('1.135.0');
		expect(resolveVar('pin.sha', CONTEXT)).toBe(CONTEXT.pinSha);
		expect(resolveVar('pin.date', CONTEXT)).toBe('2026-08-25');
		expect(resolveVar('patchset.commit', CONTEXT)).toBe(CONTEXT.patchSetCommit);
		expect(resolveVar('build.date', CONTEXT)).toBe('2026-08-25');
	});

	it('refuses a name it does not know', () => {
		expect(codeOf(() => resolveVar('pin.branch', CONTEXT)).code).toBe('OVERLAY-SCHEMA');
	});
});

describe('applyOperations', () => {
	it('sets, creating the objects along the path', () => {
		const overlay = parseOverlay(
			withOperations([
				{ op: 'set', path: ['displayName'], value: 'PatchSet' },
				{ op: 'set', path: ['gallery', 'serviceUrl'], value: 'https://gallery.invalid' }
			]),
			ARTIFACT
		);
		expect(applyOperations({}, overlay.operations, CONTEXT)).toEqual({
			displayName: 'PatchSet',
			gallery: { serviceUrl: 'https://gallery.invalid' }
		});
	});

	it('substitutes $var at materialization time', () => {
		const overlay = parseOverlay(withOperations([{ op: 'set', path: ['pin'], value: { $var: 'pin.sha' } }]), ARTIFACT);
		expect(applyOperations({}, overlay.operations, CONTEXT)).toEqual({ pin: CONTEXT.pinSha });
	});

	it('removes a key, and removing an absent key is not an error', () => {
		const overlay = parseOverlay(
			withOperations([
				{ op: 'remove', path: ['displayName'] },
				{ op: 'remove', path: ['neverThere'] },
				{ op: 'remove', path: ['deep', 'gone'] }
			]),
			ARTIFACT
		);
		expect(applyOperations({ displayName: 'x', keep: 1 }, overlay.operations, CONTEXT)).toEqual({ keep: 1 });
	});

	it('appends once to an array, and makes the array when the key is absent', () => {
		// ##OVERLAY-APPEND: the product's element goes last; a second run, or a
		// materialized target read back, does not add it twice.
		const overlay = parseOverlay(
			withOperations([
				{ op: 'append', path: ['builtInAddons'], value: { name: 'acme.pack', version: '1.0.0' } },
				{ op: 'append', path: ['builtInAddons'], value: { name: 'acme.pack', version: '1.0.0' } },
				{ op: 'append', path: ['gallery', 'extra'], value: { $var: 'pin.tag' } }
			]),
			ARTIFACT
		);
		const document = applyOperations(
			{ builtInAddons: [{ name: 'upstream.one', version: '2.0.0' }], gallery: {} },
			overlay.operations,
			CONTEXT
		);
		expect(document).toEqual({
			builtInAddons: [
				{ name: 'upstream.one', version: '2.0.0' },
				{ name: 'acme.pack', version: '1.0.0' }
			],
			gallery: { extra: [CONTEXT.pinTag] }
		});
	});

	it('refuses to append where the document holds something that is not an array', () => {
		const overlay = parseOverlay(withOperations([{ op: 'append', path: ['displayName'], value: 'x' }]), ARTIFACT);
		expect(() => applyOperations({ displayName: 'Code - OSS' }, overlay.operations, CONTEXT)).toThrow(/not an array/u);
	});

	it('does not mutate the document it was given', () => {
		const overlay = parseOverlay(withOperations([{ op: 'set', path: ['displayName'], value: 'PatchSet' }]), ARTIFACT);
		const base = { displayName: 'Code - OSS' };
		applyOperations(base, overlay.operations, CONTEXT);
		expect(base.displayName).toBe('Code - OSS');
	});
});

describe('the dev channel', () => {
	function devChannel(operations: unknown): { document: Record<string, unknown>; warnings: string[] } {
		const tree = makeTempRoot('overlay-dev');
		const overlay: Overlay = parseOverlay(withOperations(operations), ARTIFACT);
		const warnings: string[] = [];
		// No pin to seed nested keys from here: the temporary tree is not a git
		// repository, which is exactly the "cannot be answered" case the seeding
		// and the ignore check both step around. The e2e load test covers the
		// seeding against a real tree.
		const result = writeDevChannel(stubProjectType, tree, [overlay], CONTEXT, '', (text) => {
			warnings.push(text);
		});
		return { document: JSON.parse(readFileSync(result.path, 'utf8')) as Record<string, unknown>, warnings };
	}

	it('flattens to top-level keys and substitutes variables', () => {
		const { document, warnings } = devChannel([
			{ op: 'set', path: ['displayName'], value: 'PatchSet' },
			{ op: 'set', path: ['addonGallery'], value: { serviceUrl: 'https://gallery.invalid', itemUrl: 'https://item.invalid' } },
			{ op: 'set', path: ['patchsetUpstreamPin'], value: { $var: 'pin.tag' } }
		]);
		expect(document).toEqual({
			displayName: 'PatchSet',
			addonGallery: { serviceUrl: 'https://gallery.invalid', itemUrl: 'https://item.invalid' },
			patchsetUpstreamPin: '1.135.0'
		});
		expect(warnings).toEqual([]);
	});

	it('warns that remove cannot be expressed and leaves the key out', () => {
		const { document, warnings } = devChannel([
			{ op: 'set', path: ['displayName'], value: 'PatchSet' },
			{ op: 'remove', path: ['telemetry'] }
		]);
		expect(document).toEqual({ displayName: 'PatchSet' });
		expect(warnings.length).toBe(1);
		expect(warnings[0]).toContain('remove telemetry');
		expect(warnings[0]).toContain('dev channel');
	});

	it('writes a nested set without a warning: the top-level key is seeded from the pin', () => {
		// Without a tree to read the pin from, the seeding finds nothing and the
		// operation still applies; what matters here is that a nested path is a
		// normal thing to write in the dev channel, not a reported degradation.
		const { document, warnings } = devChannel([{ op: 'set', path: ['addonGallery', 'serviceUrl'], value: 'https://gallery.invalid' }]);
		expect(warnings).toEqual([]);
		expect(document).toEqual({ addonGallery: { serviceUrl: 'https://gallery.invalid' } });
	});

	it('carries a top-level append as the whole key, seeded from the pin when there is one', () => {
		// Without a tree to read the pin from, the array starts empty and holds
		// the product's element alone (##OVERLAY-APPEND, ##OVERLAY-TWO-CHANNELS).
		const { document, warnings } = devChannel([{ op: 'append', path: ['builtInAddons'], value: { name: 'acme.pack' } }]);
		expect(warnings).toEqual([]);
		expect(document).toEqual({ builtInAddons: [{ name: 'acme.pack' }] });
	});

	it('writes two-space JSON with a final newline', () => {
		const tree = makeTempRoot('overlay-bytes');
		const overlay = parseOverlay(withOperations([{ op: 'set', path: ['displayName'], value: 'PatchSet' }]), ARTIFACT);
		const result = writeDevChannel(stubProjectType, tree, [overlay], CONTEXT, '');
		expect(readFileSync(result.path, 'utf8')).toBe('{\n  "displayName": "PatchSet"\n}\n');
		expect(result.path).toBe(join(tree, 'manifest.overrides.json'));
		expect(result.overlayIds).toEqual(['CK-product-001']);
	});

	it('writes nothing when no overlay targets manifest.json', () => {
		const tree = makeTempRoot('overlay-other');
		const other = parseOverlay({ ...VALID, target: 'package.json' }, 'delta/overlays/package.json.overlay.json');

		const result = writeDevChannel(stubProjectType, tree, [other], CONTEXT, '');

		expect(result.written).toBe(false);
		expect(result.overlayIds).toEqual([]);
		expect(existsSync(result.path)).toBe(false);
	});

	it('empties an existing file when the last product overlay is gone', () => {
		const tree = makeTempRoot('overlay-emptied');
		writeFileSync(join(tree, 'manifest.overrides.json'), '{\n  "displayName": "PatchSet"\n}\n', 'utf8');

		const result = writeDevChannel(stubProjectType, tree, [], CONTEXT, '');

		expect(result.written).toBe(true);
		expect(readFileSync(result.path, 'utf8')).toBe('{}\n');
	});

	it('refuses an existing manifest.overrides.json symlink without overwriting its target', () => {
		const tree = makeTempRoot('overlay-dev-symlink');
		const outside = makeTempRoot('overlay-dev-symlink-outside');
		const victim = join(outside, 'victim.json');
		writeFileSync(victim, '{"outside":true}\n', 'utf8');
		const path = join(tree, 'manifest.overrides.json');
		rmSync(path, { force: true });
		symlinkSync(victim, path);
		const overlay = parseOverlay(withOperations([{ op: 'set', path: ['displayName'], value: 'PatchSet' }]), ARTIFACT);

		expect(() => writeDevChannel(stubProjectType, tree, [overlay], CONTEXT, '')).toThrow(/symlink/i);
		expect(readFileSync(victim, 'utf8')).toBe('{"outside":true}\n');
	});
});

describe('devChannelIgnoreWarning', () => {
	/** A real repository: the question is one only git can answer. */
	function repo(label: string, gitignore: string | null): string {
		const tree = makeTempRoot(label);
		runGit({ args: ['init', '--quiet', '--initial-branch=main', '.'], cwd: tree });
		if (gitignore !== null) {
			writeFileSync(join(tree, '.gitignore'), gitignore, 'utf8');
		}
		return tree;
	}

	it('warns when the tree does not ignore the dev-channel file', () => {
		const warning = devChannelIgnoreWarning(stubProjectType, repo('overlay-ignore-missing', null));
		expect(warning).not.toBeNull();
		expect(warning).toContain('manifest.overrides.json');
		expect(warning).toContain('.gitignore');
	});

	it('says nothing when the tree ignores it', () => {
		expect(devChannelIgnoreWarning(stubProjectType, repo('overlay-ignore-present', 'manifest.overrides.json\n'))).toBeNull();
	});

	it('says nothing when git cannot answer at all', () => {
		// Not a repository: the load would have failed long before this point,
		// and a warning here would only be noise.
		expect(devChannelIgnoreWarning(stubProjectType, makeTempRoot('overlay-ignore-norepo'))).toBeNull();
	});
});
