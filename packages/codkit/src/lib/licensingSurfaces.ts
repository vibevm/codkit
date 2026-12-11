/** @scope spec://codkit/modules/codkit/PROP-019#GEN-LICENSING */
// The licence surfaces of a product, computed once from the profile and the
// type's licensing area, so that the writer (`gen licensing`, ##GEN-LICENSING)
// and the checker (`verify`, ##VERIFY-LICENSING) read the same expectations:
// which overlay operations each manifest field takes, with the pin's value as
// `expectUpstream`; where the licence file goes and what its text is; which
// component licences travel with the product and from where; which renderings
// the family's installers read; where the guard lives.
//
// Nothing here writes: a surface is a description, and the two callers decide
// whether to write it or to compare it with what the patch set carries.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LicensingArea, ProjectType } from '@codkit/type-api';
import { requireCapability } from '../types/capability.ts';
import { decodeUtf8Strict } from './bytes.ts';
import type { CodkitConfig } from './configFile.ts';
import { valueAtPath } from './layers/overlay.ts';
import type { JsonLike, OverlayOperation } from './layers/overlay.ts';
import { CODKIT_DELIVERED_DIR, DEFAULT_LICENCE_FILE, readLicensingDeclaration } from './licensingProfile.ts';
import type { LicensingProfile } from './licensingProfile.ts';
import { ckError } from './messages.ts';
import { parsePolicyExpression } from './organizationPolicy.ts';
import { encodePatchName } from './patchFormat.ts';
import { bytesAtPin } from './pinBytes.ts';
import { RUNTIME_VERSION_FILE } from './runtimePackage.ts';
import { PATCHES_DIR } from './syncEngine.ts';
import { localPinShaOf } from './treeIdentity.ts';

/** The component under which the tool's own licence text travels when its runtime library is delivered. */
export const CODKIT_COMPONENT = 'codkit';

/** The file of the tool root carrying the tool's licence, shipped as the text of the component `codkit`. */
export const CODKIT_LICENCE_FILE = 'LICENSE.md';

/** The id of the leftover guard's suite, which the surfaces name among their contract tests. */
export const LICENCE_GUARD_SUITE = 'licence-leftovers';

export type LicenceOverlaySurface = {
	readonly target: string;
	readonly operations: readonly OverlayOperation[];
};

export type LicenceFileSurface = {
	/** Path from the tree root. */
	readonly treePath: string;
	/** The add-file patch carrying it, from the patch-set root. */
	readonly artifact: string;
	/** The exact content, ending with a newline. */
	readonly text: string;
};

export type ComponentLicenceSurface = LicenceFileSurface & { readonly component: string };

export type RenderingSurface = {
	readonly treePath: string;
	readonly artifact: string;
	readonly format: 'rtf' | 'text';
};

export type GuardSurface = {
	/** Path from the patch-set root, inside the own layer. */
	readonly artifact: string;
	readonly suite: string;
	readonly test: string;
	/** The lines the family needs in front of the suite; empty for a family that needs none. */
	readonly preamble: readonly string[];
	/** The tree path the family's runner starts in; empty for the tree root. */
	readonly runnerDirectory: string;
};

/** ##GEN-LICENSING (6): one line of an ignore file that keeps a file out of the distributable, and the patch that adds it. */
export type ExclusionSurface = {
	/** The ignore file, from the tree root. */
	readonly ignoreFile: string;
	/** The line the ignore file gains. */
	readonly entry: string;
	/** The patch of the ignore file, from the patch-set root. */
	readonly artifact: string;
};

export type LicensingSurfaces = {
	/** The own expression of the product, canonical. */
	readonly expression: string;
	/** The canonical text of that expression, from the trusted profile. */
	readonly canonicalText: string;
	readonly overlays: readonly LicenceOverlaySurface[];
	readonly licenceFile: LicenceFileSurface;
	readonly components: readonly ComponentLicenceSurface[];
	readonly renderings: readonly RenderingSurface[];
	readonly exclusions: readonly ExclusionSurface[];
	readonly guard: GuardSurface;
};

export type LicensingSurfacesOptions = {
	readonly profile: LicensingProfile;
	readonly type: ProjectType;
	readonly config: CodkitConfig;
	readonly patchesDir: string;
	readonly treeDir: string;
	readonly toolRoot: string;
};

/** The licensing area of the type, or the refusal every verb of the area makes (##TYPE-CAPABILITY-REFUSAL). */
export function licensingAreaOf(type: ProjectType, what: string): LicensingArea {
	requireCapability(type, 'licensing', what);
	const area = type.licensing;
	if (area === undefined) {
		throw ckError(
			'ARTIFACT-BROKEN',
			`the project type ${type.id} declares licensing and answers no area`,
			'the type package is inconsistent'
		);
	}
	return area;
}

/** The own expression of the product, canonical: the profile's default own licence. */
export function productExpression(profile: LicensingProfile): string {
	const parsed = parsePolicyExpression(profile.selected.policy.ownLicense);
	if (!parsed.ok)
		throw ckError(
			'CONFIG',
			`the profile's own licence does not parse: ${parsed.problems.join('; ')}`,
			'fix the profile in the trusted store'
		);
	return parsed.value.canonical;
}

/**
 * ##GEN-LICENSING: the canonical text of an expression - the profile's custom
 * text for a `LicenseRef-` identifier, its trusted standard text otherwise. A
 * compound expression has no single text, and an identifier the profile keeps
 * no text for cannot become the licence file of a product.
 */
export function canonicalTextOf(profile: LicensingProfile, expression: string): string {
	const parsed = parsePolicyExpression(expression);
	if (!parsed.ok) throw ckError('CONFIG', `the expression ${expression} does not parse`, 'fix the profile in the trusted store');
	const id = parsed.value.licenses[0];
	if (id === undefined || parsed.value.licenses.length !== 1 || parsed.value.exceptions.length !== 0) {
		throw ckError(
			'CONFIG',
			`the own licence ${expression} is a compound expression and has no single text to ship as the licence file`,
			'declare a single licence identifier as the own licence of the profile'
		);
	}
	const { policy } = profile.selected;
	const record = id.startsWith('LicenseRef-')
		? policy.customLicenses.find((entry) => entry.id === id)
		: (policy.standardLicenseTexts ?? []).find((entry) => entry.id === id);
	if (record === undefined) {
		throw ckError(
			'CONFIG',
			`the profile carries no text for the own licence ${id}`,
			id.startsWith('LicenseRef-')
				? 'add the licence to customLicenses of the profile with its canonical text and SHA-256'
				: 'add the licence to standardLicenseTexts of the profile with its canonical text and SHA-256'
		);
	}
	return record.text;
}

/** The artifact of the patch of a tree path - an add-file patch of a surface, or the patch of an upstream ignore file. */
export function addFileArtifactOf(treePath: string): string {
	return `${PATCHES_DIR}/${encodePatchName(treePath)}`;
}

/** `<directory>/<name>`, or `<name>` at the root. */
function under(directory: string, name: string): string {
	return directory === '' ? name : `${directory}/${name}`;
}

/** The tree path of the licence file for a declared (or default) file name. */
function licenceFileTreePath(area: LicensingArea, fileName: string): string {
	return under(area.licenceFileDirectory, fileName);
}

/**
 * ##LICENCE-DOCUMENT-NAMES: the tree path of a component licence - a Markdown
 * document named in upper case, `LICENSE-<COMPONENT>.md`, in the component
 * licence directory; the component keeps its lower-case name in the type's
 * answer, and the file name is where the case changes.
 */
function componentTreePath(area: LicensingArea, component: string): string {
	return under(area.componentLicenceDirectory, `LICENSE-${component.toUpperCase()}.md`);
}

/**
 * ##LICENCE-DOCUMENT-EXEMPTION (PROP-006): the tree paths of the licence surfaces
 * an add-file patch ships verbatim - the licence file, the component licences,
 * the renderings. They are documents, not code: `verify` compares their bodies
 * with the canonical texts and the guard checks the digest of the licence
 * file, so a marker block inside one would corrupt the very text it protected.
 * The paths follow from the type's area and the declaration's file name alone -
 * never from the trusted store - so `verify` and `save` read such a patch as
 * block-free on any machine. Without the area or without a declaration there
 * are no surfaces, and the set is empty.
 */
/**
 * Tree paths of upstream licence files modified in place under an
 * `upstreamPreserving` licensing policy (additive copyright notice without code
 * marker blocks).
 */
export function preservingLicenceDocumentPaths(type: ProjectType): ReadonlySet<string> {
	return new Set(type.licensing?.upstreamPreserving?.upstreamLicenceFiles ?? []);
}

export function licensingDocumentPaths(patchesDir: string, type: ProjectType): ReadonlySet<string> {
	const area = type.licensing;
	if (area === undefined) return new Set();
	const paths = new Set<string>(area.upstreamPreserving?.upstreamLicenceFiles ?? []);
	const read = readLicensingDeclaration(patchesDir);
	if (read === null) return paths;
	const { declaration } = read;
	const block = declaration.codkitReleaseLicensing === 2 ? declaration.product : undefined;
	paths.add(licenceFileTreePath(area, block?.licenseFile ?? DEFAULT_LICENCE_FILE));
	paths.add(componentTreePath(area, CODKIT_COMPONENT));
	for (const file of area.upstreamLicenceFiles) paths.add(componentTreePath(area, file.component));
	for (const rendering of area.renderings) paths.add(rendering.path);
	return paths;
}

/** The JSON document of an overlay target at the pin, for the `expectUpstream` of every field. */
function documentAtPin(options: LicensingSurfacesOptions, target: string): { readonly [key: string]: JsonLike } {
	const bytes = bytesAtPin(options.treeDir, localPinShaOf(options.treeDir, options.config), target);
	if (bytes === null) {
		throw ckError(
			'CONFIG',
			`the overlay target ${target} is absent at the pin`,
			'the type names a manifest the upstream does not carry at this pin',
			target
		);
	}
	const text = decodeUtf8Strict(bytes);
	let parsed: unknown;
	try {
		parsed = text === null ? undefined : JSON.parse(text);
	} catch {
		parsed = undefined;
	}
	if (parsed === undefined || parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw ckError(
			'CONFIG',
			`the overlay target ${target} at the pin is not a JSON object`,
			'write the overlay of this target by hand',
			target
		);
	}
	return parsed as { readonly [key: string]: JsonLike };
}

/**
 * ##GEN-LICENSING (1): the overlay operations of the manifest fields, grouped by
 * target in the order the type lists them. A `url` field without a declared URL
 * is removed when the pin carries it and skipped when it does not.
 */
function overlaySurfaces(options: LicensingSurfacesOptions, area: LicensingArea, expression: string): readonly LicenceOverlaySurface[] {
	const byTarget = new Map<string, OverlayOperation[]>();
	const documents = new Map<string, { readonly [key: string]: JsonLike }>();
	for (const field of area.fields) {
		let document = documents.get(field.target);
		if (document === undefined) {
			document = documentAtPin(options, field.target);
			documents.set(field.target, document);
		}
		const upstream = valueAtPath(document, field.path);
		const expectUpstream: JsonLike = upstream === undefined ? { $absent: true } : upstream;
		let operation: OverlayOperation | null;
		if (field.role === 'expression') operation = { op: 'set', path: field.path, value: expression, expectUpstream };
		else if (field.role === 'file-name')
			operation = { op: 'set', path: field.path, value: options.profile.product.licenseFile, expectUpstream };
		else if (options.profile.product.url !== null)
			operation = { op: 'set', path: field.path, value: options.profile.product.url, expectUpstream };
		else operation = upstream === undefined ? null : { op: 'remove', path: field.path, expectUpstream };
		if (operation === null) continue;
		const operations = byTarget.get(field.target) ?? [];
		operations.push(operation);
		byTarget.set(field.target, operations);
	}
	return [...byTarget.entries()].map(([target, operations]) => ({ target, operations }));
}

/**
 * ##GEN-LICENSING (3): the component licences - every upstream licence file the
 * type names, byte for byte from the pin, and the tool's own text when the
 * runtime library is delivered into the own layer: its version file is present
 * under the delivered directory. The notice copy `standards load` places there
 * is not the library, and a product that compiles nothing of the tool ships no
 * component of it.
 */
function componentSurfaces(options: LicensingSurfacesOptions, area: LicensingArea): readonly ComponentLicenceSurface[] {
	const components: ComponentLicenceSurface[] = [];
	for (const file of area.upstreamLicenceFiles) {
		if (file.component === CODKIT_COMPONENT) {
			throw ckError(
				'CONFIG',
				`the type names the component ${CODKIT_COMPONENT}, which is the tool's own`,
				'name the upstream component differently'
			);
		}
		const bytes = bytesAtPin(options.treeDir, localPinShaOf(options.treeDir, options.config), file.path);
		const text = bytes === null ? null : decodeUtf8Strict(bytes);
		if (text === null) {
			throw ckError(
				'CONFIG',
				`the upstream licence file ${file.path} is absent at the pin or is not UTF-8`,
				'the type names a licence file the upstream carries as text at this pin',
				file.path
			);
		}
		const treePath = componentTreePath(area, file.component);
		components.push({
			component: file.component,
			treePath,
			artifact: addFileArtifactOf(treePath),
			text: text.endsWith('\n') ? text : `${text}\n`
		});
	}
	if (runtimeLibraryDelivered(options.patchesDir)) {
		const text = toolLicenceText(readFileSync(join(options.toolRoot, CODKIT_LICENCE_FILE), 'utf8'));
		const treePath = componentTreePath(area, CODKIT_COMPONENT);
		components.push({
			component: CODKIT_COMPONENT,
			treePath,
			artifact: addFileArtifactOf(treePath),
			text: text.endsWith('\n') ? text : `${text}\n`
		});
	}
	return components;
}

/**
 * ##GEN-LICENSING: the tool's own licence text a product carries - the part of
 * the tool's licence file above its first `---` line, its copyright notice and
 * its licence. The notes below that line describe the tool's own repository -
 * its npm dependencies, its specifications, its Vibe packages - none of which
 * the delivered runtime library brings along, and the release scrub refuses
 * their paths (PROP-007 ##PUBLISH-SCRUB-FAIL-CLOSED). A file without such a
 * line is the licence as a whole. Its line endings stay as they are.
 */
export function toolLicenceText(file: string): string {
	const lines = file.split('\n');
	const rule = lines.findIndex((line) => line.trim() === '---');
	const kept = rule === -1 ? lines : lines.slice(0, rule);
	while (kept.length > 0 && (kept[kept.length - 1] ?? '').trim() === '') kept.pop();
	return `${kept.join('\n')}\n`;
}

/** Whether the tool's runtime library is delivered into the own layer: the version file of the library is under the delivered directory. */
export function runtimeLibraryDelivered(patchesDir: string): boolean {
	return existsSync(join(patchesDir, ...CODKIT_DELIVERED_DIR.split('/'), ...RUNTIME_VERSION_FILE.split('/')));
}

/** ##GEN-LICENSING (6): what the family's distributable leaves out, each through one line of an ignore file the type names. */
function exclusionSurfaces(area: LicensingArea): readonly ExclusionSurface[] {
	return (area.distributableExclusions ?? []).map((exclusion) => ({
		ignoreFile: exclusion.ignoreFile,
		entry: exclusion.entry,
		artifact: addFileArtifactOf(exclusion.ignoreFile)
	}));
}

/** Every surface of the product, as the writer writes it and the checker expects it. */
export function licensingSurfaces(options: LicensingSurfacesOptions): LicensingSurfaces {
	const area = licensingAreaOf(options.type, 'the licence surfaces');
	const expression = productExpression(options.profile);
	const canonicalText = canonicalTextOf(options.profile, expression);
	const licenceTreePath = licenceFileTreePath(area, options.profile.product.licenseFile);
	const guard = area.guard(options.config.typeConfig.ownRoot);
	return {
		expression,
		canonicalText,
		overlays: overlaySurfaces(options, area, expression),
		licenceFile: { treePath: licenceTreePath, artifact: addFileArtifactOf(licenceTreePath), text: canonicalText },
		components: componentSurfaces(options, area),
		renderings: area.renderings.map((rendering) => ({
			treePath: rendering.path,
			artifact: addFileArtifactOf(rendering.path),
			format: rendering.format
		})),
		exclusions: exclusionSurfaces(area),
		guard: {
			artifact: guard.path,
			suite: guard.suite,
			test: guard.test,
			preamble: guard.preamble ?? [],
			runnerDirectory: guard.runnerDirectory ?? ''
		}
	};
}
