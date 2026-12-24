// unit: the marker parser of PROP-004 sec. 3 (PROP-013 ##UT-MARKERS).
//
// Every case is a synthetic file: the parser reads bytes and an extension and
// answers with blocks and diagnostics, so no repository is needed. The forms
// come from the shipped conventions.json, not from a copy of it.

import { describe, expect, it } from 'vitest';
import { encodeUtf8 } from '../../src/lib/bytes.ts';
import { markerFormFor, markerKeyOf, parseMarkers } from '../../src/lib/markers.ts';
import type { MarkerParseResult } from '../../src/lib/markers.ts';
import type { ErrorCode } from '../../src/lib/messages.ts';
import { idPatternOf } from '../../src/lib/conventionsFile.ts';
import { conventions } from '../support/conventions.ts';

function parse(text: string, ext: string): MarkerParseResult {
	return parseMarkers(encodeUtf8(text), ext, conventions(), `fixture${ext}`);
}

function codes(result: MarkerParseResult): ErrorCode[] {
	return result.errors.map((error) => error.code);
}

/** A file body with a marker block around one line, in the form of `ext`. */
function fileWithBlock(ext: string, id: string): string {
	const form = markerFormFor(ext, conventions());
	if (form === null) {
		throw new Error(`no marker form for ${ext}`);
	}
	return [
		'first line',
		`\t${form.open}begin ${id}${form.close}`,
		'\tthe body of the block',
		`\t${form.open}end ${id}${form.close}`,
		'last line',
		''
	].join('\n');
}

describe('the marker key of a path (PROP-004 ##MR-FORM-KEY)', () => {
	it('is the extension, the whole name of a dotfile without one, or the exact basename for extensionless files', () => {
		expect(markerKeyOf('src/vs/nls.ts')).toBe('.ts');
		expect(markerKeyOf('packages/sample/.vscodeignore')).toBe('.vscodeignore');
		expect(markerKeyOf('.gitignore')).toBe('.gitignore');
		expect(markerKeyOf('build/.config.json')).toBe('.json');
		expect(markerKeyOf('Makefile')).toBe('Makefile');
		expect(markerKeyOf('chrome/DEPS')).toBe('DEPS');
		expect(markerKeyOf('chrome/OWNERS')).toBe('OWNERS');
		expect(markerKeyOf('third_party/lib/METADATA')).toBe('METADATA');
		expect(markerKeyOf('BUILD')).toBe('BUILD');
		expect(markerKeyOf('C:\\tree\\packages\\.npmignore')).toBe('.npmignore');
	});

	it('gives extensionless Chromium files the hash form and never confuses bare names with extensions or prototype keys', () => {
		for (const name of ['DEPS', 'chrome/OWNERS', 'third_party/foo/METADATA', 'BUILD']) {
			expect(markerFormFor(markerKeyOf(name), conventions()), name).toEqual({ open: '# codkit:', close: '' });
		}
		expect(markerFormFor(markerKeyOf('dir/c'), conventions())).toBeNull();
		expect(markerFormFor(markerKeyOf('dir/ts'), conventions())).toBeNull();
		expect(markerFormFor(markerKeyOf('constructor'), conventions())).toBeNull();
		expect(markerFormFor(markerKeyOf('toString'), conventions())).toBeNull();
		const text = ['deps = {}', '# codkit:begin CK-build-1000', 'vars = {}', '# codkit:end CK-build-1000', ''].join('\n');
		const result = parseMarkers(encodeUtf8(text), markerKeyOf('DEPS'), conventions(), 'DEPS');
		expect(codes(result)).toEqual([]);
		expect(result.blocks).toEqual([{ id: 'CK-build-1000', beginLine: 2, endLine: 4 }]);
	});

	it('gives the ignore files of the shipped conventions the hash form, and parses a block in one', () => {
		for (const name of ['.vscodeignore', '.gitignore', '.npmignore']) {
			expect(markerFormFor(markerKeyOf(name), conventions())).toEqual({ open: '# codkit:', close: '' });
		}
		expect(markerFormFor(markerKeyOf('.dockerignore'), conventions())).toBeNull();
		const text = ['node_modules/**', '# codkit:begin CK-shell-001', 'LICENSE', '# codkit:end CK-shell-001', ''].join('\n');
		const result = parseMarkers(encodeUtf8(text), markerKeyOf('.vscodeignore'), conventions(), '.vscodeignore');
		expect(codes(result)).toEqual([]);
		expect(result.blocks).toEqual([{ id: 'CK-shell-001', beginLine: 2, endLine: 4 }]);
	});
});

describe('marker forms', () => {
	it('finds the block in every comment form of PROP-004 sec. 1', () => {
		for (const ext of ['.ts', '.css', '.html', '.sh']) {
			const result = parse(fileWithBlock(ext, 'CK-shell-001'), ext);

			expect(codes(result), ext).toEqual([]);
			expect(result.blocks, ext).toEqual([{ id: 'CK-shell-001', beginLine: 2, endLine: 4 }]);
		}
	});

	it('accepts the js, md and yaml aliases of those forms', () => {
		for (const ext of ['.js', '.mjs', '.cjs', '.jsonc', '.md', '.svg', '.ps1', '.yml', '.yaml']) {
			const result = parse(fileWithBlock(ext, 'CK-build-042'), ext);

			expect(codes(result), ext).toEqual([]);
			expect(result.blocks.length, ext).toBe(1);
		}
	});

	it('refuses a file whose extension has no marker form', () => {
		const result = parse('{\n\t"a": 1\n}\n', '.json');

		expect(codes(result)).toEqual(['FORBIDDEN-TARGET']);
		expect(result.errors[0]?.hint).toContain('resource-file');
		expect(result.blocks).toEqual([]);
	});

	it('normalizes dotted extensions case-insensitively without prepending dots to bare names', () => {
		expect(markerFormFor('ts', conventions())).toBeNull();
		expect(markerFormFor('.TS', conventions())).toEqual({ open: '// codkit:', close: '' });
		expect(markerFormFor('.css', conventions())).toEqual({ open: '/* codkit:', close: ' */' });
		expect(markerFormFor('.CC', conventions())).toEqual({ open: '// codkit:', close: '' });
		expect(markerFormFor('.GN', conventions())).toEqual({ open: '# codkit:', close: '' });
		expect(markerFormFor('.GRD', conventions())).toEqual({ open: '<!-- codkit:', close: ' -->' });
		expect(markerFormFor('DEPS', conventions())).toEqual({ open: '# codkit:', close: '' });
		const missing = parseMarkers(encodeUtf8('all:\n\techo ok\n'), markerKeyOf('Makefile'), conventions(), 'Makefile');
		expect(codes(missing)).toEqual(['FORBIDDEN-TARGET']);
		expect(missing.errors[0]?.message).toContain('"Makefile"');
		expect(missing.errors[0]?.message).not.toContain('".makefile"');
	});

	it('accepts both 3-digit and 4-digit intervention ids', () => {
		const idRe = new RegExp(idPatternOf(['shell', 'build']));
		expect(idRe.test('CK-shell-001')).toBe(true);
		expect(idRe.test('CK-shell-1000')).toBe(true);
		expect(idRe.test('CK-shell-9999')).toBe(true);
		expect(idRe.test('CK-shell-10000')).toBe(false);
		expect(idRe.test('CK-shell-01')).toBe(false);
	});

	it('ignores the documentation keys of markerComment', () => {
		expect(markerFormFor('_doc', conventions())).toBeNull();
	});
});

describe('marker rules', () => {
	it('reports MARKER-NESTED for a block inside a block', () => {
		const result = parse(
			['// codkit:begin CK-shell-001', '// codkit:begin CK-shell-002', '// codkit:end CK-shell-002', '// codkit:end CK-shell-001', ''].join(
				'\n'
			),
			'.ts'
		);

		expect(codes(result)).toEqual(['MARKER-NESTED']);
		expect(result.errors[0]?.line).toBe(2);
	});

	it('reports MARKER-UNBALANCED for an end without a begin', () => {
		const result = parse('const a = 1;\n// codkit:end CK-shell-001\n', '.ts');

		expect(codes(result)).toEqual(['MARKER-UNBALANCED']);
		expect(result.errors[0]?.line).toBe(2);
		expect(result.blocks).toEqual([]);
	});

	it('reports MARKER-UNBALANCED when the end closes another id', () => {
		const result = parse('// codkit:begin CK-shell-001\n// codkit:end CK-shell-002\n', '.ts');

		expect(codes(result)).toContain('MARKER-UNBALANCED');
	});

	it('reports MARKER-UNCLOSED for a block that never ends', () => {
		const result = parse('// codkit:begin CK-shell-001\nconst a = 1;\n', '.ts');

		expect(codes(result)).toEqual(['MARKER-UNCLOSED']);
		// The diagnostic points at the begin marker, not at the end of the file.
		expect(result.errors[0]?.line).toBe(1);
	});

	it('lets one id open several blocks in a file: an import line and a call site are one graft', () => {
		const result = parse(
			[
				'// codkit:begin CK-shell-001',
				"import { hook } from './own/hook.js';",
				'// codkit:end CK-shell-001',
				'const between = 1;',
				'// codkit:begin CK-shell-001',
				'hook(between);',
				'// codkit:end CK-shell-001',
				''
			].join('\n'),
			'.ts'
		);

		expect(codes(result)).toEqual([]);
		expect(result.blocks.map((block) => [block.id, block.beginLine, block.endLine])).toEqual([
			['CK-shell-001', 1, 3],
			['CK-shell-001', 5, 7]
		]);
	});

	it('reports MARKER-BAD-ID for a well-formed marker with an unknown subsystem', () => {
		const result = parse('// codkit:begin CK-nosuch-001\n// codkit:end CK-nosuch-001\n', '.ts');

		expect(codes(result)).toEqual(['MARKER-BAD-ID', 'MARKER-BAD-ID']);
		expect(result.errors[0]?.message).toContain('CK-nosuch-001');
		// The block structure is still understood, so nothing cascades.
		expect(result.blocks).toEqual([{ id: 'CK-nosuch-001', beginLine: 1, endLine: 2 }]);
	});

	it('reads an id whose subsystem carries digits or hyphens, the shape the conventions allow a subsystem', () => {
		const custom = { ...conventions(), idPattern: idPatternOf(['i18n', 'rich-text']) };
		const text =
			'// codkit:begin CK-i18n-002\n// codkit:end CK-i18n-002\n// codkit:begin CK-rich-text-001\n// codkit:end CK-rich-text-001\n';
		const result = parseMarkers(encodeUtf8(text), '.ts', custom, 'fixture.ts');

		expect(result.errors).toEqual([]);
		expect(result.blocks.map((block) => block.id)).toEqual(['CK-i18n-002', 'CK-rich-text-001']);
	});

	it('reports MARKER-MALFORMED for a line that mentions a marker but is not one', () => {
		const result = parse('\t// codkit:begin CK-Shell-001 (mount point)\n', '.ts');

		expect(codes(result)).toEqual(['MARKER-MALFORMED']);
		expect(result.errors[0]?.line).toBe(1);
		expect(result.errors[0]?.hint).toContain('// codkit:begin');
	});

	it('reports MARKER-MALFORMED when the comment form belongs to another language', () => {
		const result = parse('/* codkit:begin CK-shell-001 */\n', '.ts');

		expect(codes(result)).toEqual(['MARKER-MALFORMED']);
	});

	it('accepts leading indentation and nothing else on the line', () => {
		const ok = parse('\t\t\t// codkit:begin CK-editor-007\n\t\t\t// codkit:end CK-editor-007\n', '.ts');
		expect(codes(ok)).toEqual([]);

		const trailing = parse('// codkit:begin CK-editor-007 // and a note\n', '.ts');
		expect(codes(trailing)).toEqual(['MARKER-MALFORMED']);
	});
});

describe('marker parser byte rules', () => {
	it('reports CRLF and stops', () => {
		const result = parse('// codkit:begin CK-shell-001\r\n// codkit:end CK-shell-001\r\n', '.ts');

		expect(codes(result)).toEqual(['CRLF']);
		expect(result.errors[0]?.line).toBe(1);
		expect(result.errors[0]?.hint).toContain('core.autocrlf=false');
		// ##GIT-ENV-EOL: without core.eol=lf a checkout on Windows writes the CRLF again.
		expect(result.errors[0]?.hint).toContain('core.eol=lf');
		expect(result.blocks).toEqual([]);
	});

	it('reports ENCODING for bytes that are not UTF-8', () => {
		// 0xff never appears in valid UTF-8.
		const result = parseMarkers(new Uint8Array([0x2f, 0x2f, 0x20, 0xff, 0x0a]), '.ts', conventions(), 'broken.ts');

		expect(result.errors.map((error) => error.code)).toEqual(['ENCODING']);
		expect(result.blocks).toEqual([]);
	});
});

describe('marker parser performance', () => {
	it('parses a 5000-line file in well under 50 ms', () => {
		const lines: string[] = [];
		for (let index = 0; index < 5000; index += 1) {
			if (index === 2000) {
				lines.push('\t// codkit:begin CK-shell-001');
			} else if (index === 2002) {
				lines.push('\t// codkit:end CK-shell-001');
			} else {
				lines.push(`\tconst value${index} = ${index}; // a line of an ordinary source file`);
			}
		}
		const bytes = encodeUtf8(`${lines.join('\n')}\n`);

		// One warm-up pass, so the measurement is not the regexp compiler's.
		parseMarkers(bytes, '.ts', conventions());
		const started = performance.now();
		const result = parseMarkers(bytes, '.ts', conventions());
		const elapsed = performance.now() - started;

		expect(result.blocks).toEqual([{ id: 'CK-shell-001', beginLine: 2001, endLine: 2003 }]);
		expect(elapsed).toBeLessThan(50);
	});
});
