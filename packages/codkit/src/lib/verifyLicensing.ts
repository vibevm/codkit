/** @scope spec://codkit/modules/codkit/PROP-019#VERIFY-LICENSING */
// The licensing check of `verify` (##VERIFY-LICENSING): what a patch set that
// carries `codkit.licensing.json` has to prove on top of the integrity of its
// layers. Three questions, each with a code of its own:
//
//   * the profile. The store on the machine must approve what the declaration
//     selects (##ORGANIZATION-POLICY-TRUST): one `LICENSE-PROFILE` finding and
//     nothing more, because every later answer would be measured against a
//     profile nobody trusts. The machine that verifies carries the policy - the
//     CI machine included - and the patch set cannot supply one;
//   * the carriers. ##CONSUMER-LICENSE-CHECK over the own layers the product is
//     answerable for - the tool's delivered paths and the own manifest left out -
//     every problem a `LICENSE-HEADER` finding naming the file;
//   * the surfaces, for a type with the licensing area. The expectations of
//     ##GEN-LICENSING come from `licensingSurfaces`, the same computation the
//     writer uses, so the checker cannot drift from the writer; each disagreement
//     with what the patch set carries is a `LICENSE-SURFACE` finding naming the
//     surface and its artifact.
//
// Without a declaration nothing here speaks and `verify` is what it was. Like
// the rest of the engine the check reads and never writes: the patch set from
// its files, the tree only through its git objects at the pin.

import type { ProjectType, UpstreamPreservingLicensing } from '@codkit/type-api';
import { addFileBodyOf } from './addFilePatch.ts';
import { applyUnified } from './applyUnified.ts';
import { decodeUtf8Strict } from './bytes.ts';
import type { CodkitConfig } from './configFile.ts';
import { checkConsumerLicenses } from './consumerLicenseCheck.ts';
import { readContainedFile } from './containedFile.ts';
import { loadConventions } from './conventionsFile.ts';
import type { Conventions } from './conventionsFile.ts';
import { OVERLAYS_DIR, deepEqual, loadOverlays, overlayArtifactName, valueAtPath } from './layers/overlay.ts';
import type { Overlay, OverlayOperation } from './layers/overlay.ts';
import { loadResourceMap, resourceSourcePath } from './layers/resource.ts';
import { ownLayerPaths, readLicensingDeclaration, selectLicensingProfile } from './licensingProfile.ts';
import type { LicensingProfile } from './licensingProfile.ts';
import { licensingSurfaces } from './licensingSurfaces.ts';
import type { ComponentLicenceSurface, ExclusionSurface, LicenceOverlaySurface, LicensingSurfaces } from './licensingSurfaces.ts';
import { isCkError } from './messages.ts';
import { organizationPolicyRoot } from './organizationPolicyStore.ts';
import { encodePatchName, parseCkpatch } from './patchFormat.ts';
import { bytesAtPin } from './pinBytes.ts';
import { RELEASE_LICENSING_FILE } from './releaseLicensing.ts';
import { PATCHES_DIR } from './syncEngine.ts';
import { localPinShaOf } from './treeIdentity.ts';
import { finding } from './verifyEngine.ts';
import type { Finding } from './verifyEngine.ts';
import { readFileSync } from 'node:fs';

export type LicensingCheckOptions = {
	readonly patchesDir: string;
	readonly type: ProjectType;
	readonly config: CodkitConfig;
	/** The fork tree; read through its git objects at the pin only. */
	readonly treeDir: string;
	/** The codkit installation whose own licence text the component `codkit` carries. */
	readonly toolRoot: string;
	readonly findings: Finding[];
	/**
	 * The directory of the trusted store. It defaults to the user's `.codkit`
	 * directory (##ORGANIZATION-POLICY-TRUST); an in-process test points it at a
	 * temporary home, which is the one choice the option exists for.
	 */
	readonly trustedRoot?: string;
};

/** The hint of the profile finding: the store is the machine's, never the patch set's. */
const PROFILE_HINT =
	'install the approved profile in ~/.codkit/organization-policies.json on the machine that verifies - the CI machine included; the patch set cannot supply one';

/** The hint of every carrier finding. */
const HEADER_HINT =
	'run codkit license annotate --own, or give the file a header or a .license sidecar naming a holder of the profile and its own licence';

/** The hint of a field no overlay sets: the writer serves both the first run and the update. */
const FIELD_HINT = 'run codkit gen licensing (or --update) to write the surfaces from the profile';

/** The hint of a file surface that is missing or stale: the update path rewrites exactly these artifacts. */
const UPDATE_HINT = 'run codkit gen licensing --update';

/** The hint of a missing guard. */
const GUARD_HINT = 'run codkit gen licensing';

/** What the contained reader is told it reads, for its own refusals. */
const WHAT = 'licence surface artifact';

/**
 * ##VERIFY-LICENSING: the three checks, in the order a reviewer needs them. A
 * profile the machine does not carry ends the check after its one finding.
 */
export function checkLicensing(options: LicensingCheckOptions): void {
	const preserving = options.type.licensing?.upstreamPreserving;
	if (preserving !== undefined) {
		checkUpstreamPreserving(options, preserving);
	}
	const read = readLicensingDeclaration(options.patchesDir);
	if (read === null) {
		return;
	}
	const selected = selectLicensingProfile(options.patchesDir, read, options.trustedRoot ?? organizationPolicyRoot());
	if (!selected.ok) {
		options.findings.push(
			finding(
				'LICENSE-PROFILE',
				`the licensing declaration selects the profile ${JSON.stringify(read.declaration.profile)}, which this machine does not carry: ${selected.problems.join('; ')}`,
				PROFILE_HINT,
				RELEASE_LICENSING_FILE
			)
		);
		return;
	}
	checkCarriers(options, selected.value);
	// A type without the area states no licence anywhere in the tree, so there is
	// no surface to compare; the carriers above are type-neutral and were checked.
	if (options.type.licensing !== undefined) {
		checkSurfaces(options, selected.value);
	}
}

function checkUpstreamPreserving(options: LicensingCheckOptions, policy: UpstreamPreservingLicensing): void {
	const hint =
		'keep the patch-set licence file and preserve every upstream Copyright line alongside the declared additive notice in each upstream licence file';
	const patchSetRead = readContainedFile(options.patchesDir, policy.patchSetLicenceFile, { what: 'patch-set licence file' });
	if (patchSetRead.state !== 'ok') {
		options.findings.push(
			finding(
				'LICENSE-SURFACE',
				`patch-set licence file ${policy.patchSetLicenceFile} is missing or unreadable`,
				hint,
				policy.patchSetLicenceFile
			)
		);
	} else {
		const text = decodeUtf8Strict(patchSetRead.bytes);
		if (text === null) {
			options.findings.push(
				finding('LICENSE-SURFACE', `patch-set licence file ${policy.patchSetLicenceFile} is not UTF-8`, hint, policy.patchSetLicenceFile)
			);
		} else {
			if (!text.includes(policy.patchSetLicence)) {
				options.findings.push(
					finding(
						'LICENSE-SURFACE',
						`patch-set licence file ${policy.patchSetLicenceFile} does not carry ${JSON.stringify(policy.patchSetLicence)}`,
						hint,
						policy.patchSetLicenceFile
					)
				);
			}
			if (!text.includes(policy.additiveNotice)) {
				options.findings.push(
					finding(
						'LICENSE-SURFACE',
						`patch-set licence file ${policy.patchSetLicenceFile} does not carry additive notice ${JSON.stringify(policy.additiveNotice)}`,
						hint,
						policy.patchSetLicenceFile
					)
				);
			}
		}
	}

	const conventions = loadConventions(options.type, options.patchesDir);
	const resources = loadResourceMap(options.patchesDir)?.entries ?? [];
	const localPinSha = localPinShaOf(options.treeDir, options.config);
	for (const treePath of policy.upstreamLicenceFiles) {
		const pinBytes = bytesAtPin(options.treeDir, localPinSha, treePath);
		if (pinBytes === null) {
			options.findings.push(finding('LICENSE-SURFACE', `upstream licence file ${treePath} does not exist at the pin`, hint, treePath));
			continue;
		}
		const pinText = decodeUtf8Strict(pinBytes);
		if (pinText === null) {
			options.findings.push(finding('LICENSE-SURFACE', `upstream licence file ${treePath} at pin is not UTF-8`, hint, treePath));
			continue;
		}
		const upstreamCopyrights = pinText
			.split(/\r?\n/u)
			.map((line) => line.trim())
			.filter((line) => /^Copyright\b/iu.test(line));

		let effectiveBytes: Uint8Array = pinBytes;
		let artifactPath = treePath;
		const patchArtifact = `${PATCHES_DIR}/${encodePatchName(treePath)}`;
		const patchRead = readContainedFile(options.patchesDir, patchArtifact, { what: WHAT });
		if (patchRead.state === 'ok') {
			artifactPath = patchArtifact;
			try {
				const parsed = parseCkpatch(patchRead.bytes, conventions, patchArtifact);
				effectiveBytes = applyUnified(pinBytes, parsed);
			} catch (error) {
				options.findings.push(
					finding(
						'LICENSE-SURFACE',
						`${patchArtifact}: cannot materialize preserved licence ${treePath}: ${error instanceof Error ? error.message : String(error)}`,
						hint,
						patchArtifact
					)
				);
				continue;
			}
		} else {
			const resource = resources.find((entry) => entry.target === treePath);
			if (resource !== undefined) {
				artifactPath = resource.source;
				effectiveBytes = readFileSync(resourceSourcePath(options.patchesDir, resource));
			}
		}

		const effectiveText = decodeUtf8Strict(effectiveBytes);
		if (effectiveText === null) {
			options.findings.push(finding('LICENSE-SURFACE', `materialized licence file ${treePath} is not UTF-8`, hint, artifactPath));
			continue;
		}
		for (const copyrightLine of upstreamCopyrights) {
			if (!effectiveText.includes(copyrightLine)) {
				options.findings.push(
					finding('LICENSE-SURFACE', `${treePath} dropped upstream copyright line ${JSON.stringify(copyrightLine)}`, hint, artifactPath)
				);
			}
		}
		if (!effectiveText.includes(policy.additiveNotice)) {
			options.findings.push(
				finding(
					'LICENSE-SURFACE',
					`${treePath} does not carry required additive copyright notice ${JSON.stringify(policy.additiveNotice)}`,
					hint,
					artifactPath
				)
			);
		}
	}

	const fields = (options.type.licensing?.fields ?? []).filter((field) => field.role === 'expression');
	if (fields.length > 0) {
		const overlays = loadOverlays(options.patchesDir, options.type);
		for (const field of fields) {
			let effective: unknown;
			const targetOverlays = overlays.filter((overlay) => overlay.target === field.target);
			let setByOverlay = false;
			for (const overlay of targetOverlays) {
				for (const op of overlay.operations) {
					const samePath = op.path.length === field.path.length && op.path.every((segment, index) => segment === field.path[index]);
					if (op.op === 'set' && samePath) {
						effective = op.value;
						setByOverlay = true;
					} else if (op.op === 'remove' && samePath) {
						effective = undefined;
						setByOverlay = true;
					}
				}
			}
			if (!setByOverlay) {
				const pinBytes = bytesAtPin(options.treeDir, localPinSha, field.target);
				const pinText = pinBytes === null ? null : decodeUtf8Strict(pinBytes);
				if (pinText !== null) {
					try {
						const doc = JSON.parse(pinText) as { readonly [key: string]: import('./layers/overlay.ts').JsonLike };
						effective = valueAtPath(doc, field.path);
					} catch {
						effective = undefined;
					}
				}
			}
			if (effective !== policy.preservedExpression) {
				options.findings.push(
					finding(
						'LICENSE-SURFACE',
						`${field.target}#${field.path.join('.')} is ${JSON.stringify(effective)}, expected preserved upstream licence ${JSON.stringify(policy.preservedExpression)}`,
						hint,
						field.target
					)
				);
			}
		}
	}
}

/**
 * ##CONSUMER-LICENSE-CHECK over the own layers: the paths the product is
 * answerable for, judged with the authority of the selected profile and nothing
 * else.
 */
function checkCarriers(options: LicensingCheckOptions, profile: LicensingProfile): void {
	const report = checkConsumerLicenses(options.patchesDir, profile.selected, ownLayerPaths(options.patchesDir, options.type));
	for (const problem of report.problems) {
		options.findings.push(finding('LICENSE-HEADER', problem.message, HEADER_HINT, problem.file));
	}
}

/**
 * The surfaces of ##GEN-LICENSING, read back in the order the writer writes
 * them. A profile or a pin the surfaces cannot be computed from - no text for
 * the own licence, a target or an upstream licence file absent at the pin - is
 * one finding about the declaration: the product cannot have written what
 * cannot be described.
 */
function checkSurfaces(options: LicensingCheckOptions, profile: LicensingProfile): void {
	let surfaces: LicensingSurfaces;
	try {
		surfaces = licensingSurfaces({
			profile,
			type: options.type,
			config: options.config,
			patchesDir: options.patchesDir,
			treeDir: options.treeDir,
			toolRoot: options.toolRoot
		});
	} catch (error) {
		if (!isCkError(error) || error.code !== 'CONFIG') {
			throw error;
		}
		options.findings.push(finding('LICENSE-SURFACE', error.message, error.hint ?? FIELD_HINT, RELEASE_LICENSING_FILE));
		return;
	}
	const { findings, patchesDir } = options;
	const overlays = loadOverlays(patchesDir, options.type);
	for (const surface of surfaces.overlays) {
		checkFieldSurface(surface, overlays, findings);
	}
	const conventions = loadConventions(options.type, patchesDir);
	const body = (artifact: string): ArtifactBody => addFileBodyAt(patchesDir, artifact, conventions);
	checkLicenceFile(surfaces, body, findings);
	for (const component of surfaces.components) {
		checkComponent(component, body, findings);
	}
	// The renderer owns the bytes of a rendering; what `verify` asks is that the
	// family's installers have a file to read at all.
	for (const rendering of surfaces.renderings) {
		if (!artifactPresent(patchesDir, rendering.artifact)) {
			findings.push(
				finding('LICENSE-SURFACE', `the rendering ${rendering.treePath} has no add-file patch`, UPDATE_HINT, rendering.artifact)
			);
		}
	}
	for (const exclusion of surfaces.exclusions) {
		checkExclusion(patchesDir, exclusion, conventions, findings);
	}
	checkGuard(patchesDir, surfaces, findings);
}

/**
 * ##VERIFY-LICENSING: an exclusion of the distributable is added by a patch of
 * its ignore file whose added lines include the entry - the engine's patch of
 * ##GEN-LICENSING (6), or another patch of the file that carries the line. A
 * patch that does not read adds nothing; the schema pass of `verify` has
 * already said why.
 */
function checkExclusion(patchesDir: string, exclusion: ExclusionSurface, conventions: Conventions, findings: Finding[]): void {
	const read = readContainedFile(patchesDir, exclusion.artifact, { what: WHAT });
	if (read.state === 'absent') {
		findings.push(
			finding(
				'LICENSE-SURFACE',
				`the exclusion of ${exclusion.entry} from the distributable has no patch of ${exclusion.ignoreFile}`,
				GUARD_HINT,
				exclusion.artifact
			)
		);
		return;
	}
	let added: readonly string[] = [];
	try {
		const patch = parseCkpatch(read.bytes, conventions, exclusion.artifact);
		added = patch.hunks.flatMap((hunk) => hunk.lines.filter((line) => line.kind === '+').map((line) => line.text));
	} catch (error) {
		if (!isCkError(error)) {
			throw error;
		}
	}
	if (!added.includes(exclusion.entry)) {
		findings.push(
			finding(
				'LICENSE-SURFACE',
				`the patch of ${exclusion.ignoreFile} does not add the line ${exclusion.entry}, so the distributable keeps what the licence leaves out`,
				UPDATE_HINT,
				exclusion.artifact
			)
		);
	}
}

/**
 * ##VERIFY-LICENSING: every field is set by an overlay of its target to the
 * value the writer would write - or removed, for a `url` without `product.url`.
 * The comparison is structural, like the overlay engine's own; `expectUpstream`
 * is not compared here, because the drift check of the overlay layer owns it.
 */
function checkFieldSurface(surface: LicenceOverlaySurface, overlays: readonly Overlay[], findings: Finding[]): void {
	const ofTarget = overlays.filter((overlay) => overlay.target === surface.target);
	// The finding names the artifact a person opens: the overlay of the target
	// when there is one, else the file a scaffold would give it.
	const file = ofTarget[0]?.artifactPath ?? `${OVERLAYS_DIR}/${overlayArtifactName(surface.target)}`;
	for (const expected of surface.operations) {
		if (ofTarget.some((overlay) => overlay.operations.some((actual) => sameOperation(expected, actual)))) {
			continue;
		}
		const wanted = expected.op === 'remove' ? 'removed' : `set to ${JSON.stringify(expected.value)}`;
		findings.push(
			finding(
				'LICENSE-SURFACE',
				`the licence field ${surface.target}:${expected.path.join('.')} is not ${wanted} by an overlay of the target`,
				FIELD_HINT,
				file
			)
		);
	}
}

/** The same operation: the op and the path always, the value unless the operation removes. */
function sameOperation(expected: OverlayOperation, actual: OverlayOperation): boolean {
	if (expected.op !== actual.op || !deepEqual([...expected.path], [...actual.path])) {
		return false;
	}
	return expected.op === 'remove' || deepEqual(expected.value, actual.value);
}

/** ##VERIFY-LICENSING: the licence file's patch exists and its body is the canonical text of the own expression. */
function checkLicenceFile(surfaces: LicensingSurfaces, body: (artifact: string) => ArtifactBody, findings: Finding[]): void {
	const { licenceFile } = surfaces;
	const found = body(licenceFile.artifact);
	if (found.state === 'absent') {
		findings.push(
			finding('LICENSE-SURFACE', `the licence file ${licenceFile.treePath} has no add-file patch`, UPDATE_HINT, licenceFile.artifact)
		);
		return;
	}
	if (found.body !== licenceFile.text) {
		findings.push(
			finding(
				'LICENSE-SURFACE',
				`the add-file patch of ${licenceFile.treePath} does not carry the canonical text of ${surfaces.expression}`,
				UPDATE_HINT,
				licenceFile.artifact
			)
		);
	}
}

/** ##VERIFY-LICENSING: a component licence is declared by an add-file patch carrying the component's text byte for byte. */
function checkComponent(component: ComponentLicenceSurface, body: (artifact: string) => ArtifactBody, findings: Finding[]): void {
	const found = body(component.artifact);
	if (found.state === 'absent') {
		findings.push(
			finding(
				'LICENSE-SURFACE',
				`the component licence ${component.treePath} of ${component.component} has no add-file patch`,
				UPDATE_HINT,
				component.artifact
			)
		);
		return;
	}
	if (found.body !== component.text) {
		findings.push(
			finding(
				'LICENSE-SURFACE',
				`the add-file patch of ${component.treePath} does not carry the licence text of the component ${component.component}`,
				UPDATE_HINT,
				component.artifact
			)
		);
	}
}

/**
 * ##LICENCE-GUARD: the guard is written at the type's path. Its content is the
 * renderer's, and whether its suite covers the surfaces is the guard check's
 * question, asked of every record alike.
 */
function checkGuard(patchesDir: string, surfaces: LicensingSurfaces, findings: Finding[]): void {
	if (artifactPresent(patchesDir, surfaces.guard.artifact)) {
		return;
	}
	findings.push(
		finding('LICENSE-SURFACE', `the licence guard ${surfaces.guard.artifact} is not written`, GUARD_HINT, surfaces.guard.artifact)
	);
}

type ArtifactBody = { readonly state: 'absent' } | { readonly state: 'present'; readonly body: string | null };

/**
 * The content an add-file patch of the patch set creates. A patch that does not
 * parse, or one over an existing file, creates no such content: the loader of
 * `verify` has already raised the first, and both read as a body that is not
 * the expected one - what the surface needs is simply not there.
 */
function addFileBodyAt(patchesDir: string, artifact: string, conventions: Conventions): ArtifactBody {
	const read = readContainedFile(patchesDir, artifact, { what: WHAT });
	if (read.state === 'absent') {
		return { state: 'absent' };
	}
	try {
		return { state: 'present', body: addFileBodyOf(parseCkpatch(read.bytes, conventions, artifact)) };
	} catch (error) {
		if (!isCkError(error)) {
			throw error;
		}
		return { state: 'present', body: null };
	}
}

/** Whether the patch set carries the artifact at all; its bytes are somebody else's to judge. */
function artifactPresent(patchesDir: string, artifact: string): boolean {
	return readContainedFile(patchesDir, artifact, { what: WHAT }).state !== 'absent';
}
