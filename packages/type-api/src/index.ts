/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-API-STABILITY */
// The public surface of the contract package. A type package imports from here
// and from nowhere else in the tool; the CLI imports a type only through it.

export { CAPABILITIES, isCapability } from './capabilities.ts';
export type { Capability } from './capabilities.ts';
export type { FingerprintFiles, IdentityArea, TreeFingerprint } from './identity.ts';
export { isSafeRepoPrefix, multiRepoLayoutFields, oneOwnedDirectory } from './layout.ts';
export type { LayoutArea, LayoutConfig, OwnedDirectory, OwnedRole, Refusal } from './layout.ts';
export type {
	EntryModuleLocator,
	ExplainedLayer,
	ExplainPathContext,
	ExtensionMaterializer,
	LayersArea,
	OverlayTarget,
	OwnVerifyContext,
	OwnVerifyProblem,
	ServiceOverrideContext,
	ServiceOverrideProblem,
	ServiceOverrideVerifier
} from './layers.ts';
export type { BundleEntry, BundleHost, BundleIdentity, BundleLayer } from './layers.ts';
export type {
	BuildArea,
	BuildCommand,
	BuildStamp,
	DependencyProof,
	DependencyReceipt,
	GuardTestReader,
	PackageContainer,
	PackageHost,
	PackagePlatform,
	PackageInput,
	PackageInputUse,
	PackageTarget
} from './build.ts';
export type { AdvisoryArea, AdvisoryFiles, AdvisoryReader, AdvisoryValue } from './advisory.ts';
export type { BrandImagesArea, ImageCodec, ImageFrame, ImagePayload, ImageTargetPattern } from './brandImages.ts';
export {
	bmpCodec,
	codecs as STANDARD_IMAGE_CODECS,
	icnsCodec,
	ICNS_PNG_TYPES,
	icoCodec,
	pngCodec,
	svgCodec,
	xpmCodec
} from './imageset/codecs.ts';
export { decodeBmp, encodeBmp24, parseBmp } from './imageset/bmp.ts';
export type { BmpStructure } from './imageset/bmp.ts';
export { encodeIcns, icnsElementPayloads, parseIcns, pngDimensions } from './imageset/icns.ts';
export type { IcnsElement, IcnsElementPayload, IcnsStructure } from './imageset/icns.ts';
export { encodeIco, icoFramePayloads, icoFrameSetProblem, parseIco } from './imageset/ico.ts';
export type { IcoFrame, IcoFramePayload, IcoStructure } from './imageset/ico.ts';
export { nearestPaletteIndex, quantisePalette } from './imageset/palette.ts';
export type { PaletteColor } from './imageset/palette.ts';
export { isSvg, parseSvg } from './imageset/svg.ts';
export type { SvgSize } from './imageset/svg.ts';
export { encodeXpm, parseXpm } from './imageset/xpm.ts';
export type { XpmStructure } from './imageset/xpm.ts';
export { brokenArtifact, isBrokenArtifact } from './refusal.ts';
export type { BrokenArtifact } from './refusal.ts';
export { decodePng, encodePng, isPng, pngHeader, pngSize, rgba } from './png.ts';
export type { PngHeader, Rgba } from './png.ts';
export type { RuntimeArea } from './runtime.ts';
export type { PreviewArea, PreviewIsolation, PreviewLaunch, PreviewRecipe, PreviewRequest } from './preview.ts';
export { licensingShapeProblems, treePathProblem } from './licensing.ts';
export type {
	DistributableExclusion,
	LicenceField,
	LicenceGuard,
	LicenceHeaderStyle,
	LicenceRendering,
	LicensingArea,
	LicensingShapeSubject,
	UpstreamLicenceFile,
	UpstreamPreservingLicensing
} from './licensing.ts';
export type { StandardsArea } from './standards.ts';
export type { ConventionsArea } from './conventions.ts';
export type {
	BrandGraft,
	BundleGuardRequest,
	FeatureRequest,
	FeatureSkeleton,
	GeneratedModule,
	GeneratedRole,
	GeneratorsArea
} from './generators.ts';
export { OPTIONAL_AREAS, projectTypeProblems } from './projectType.ts';
export type { ProjectType } from './projectType.ts';
export type {
	UpstreamBaseArea,
	UpstreamBaseCheck,
	UpstreamBaseContext,
	UpstreamBaseDeltaContext,
	UpstreamBaseDeltaProblem,
	UpstreamBaseExternalRepo,
	UpstreamBaseFileBatch,
	UpstreamBaseFileRewrite,
	UpstreamBaseLayerRefContext,
	UpstreamBasePatchSpec,
	UpstreamBasePlan,
	UpstreamBaseRepoSpec
} from './upstreamBase.ts';
export { TYPE_MANIFEST_VERSION, TYPE_CONTRACT_VERSION, typeManifestSchema, validateTypeManifest } from './typeManifest.ts';
export type { TypeManifest, TypeManifestExpectation, TypeManifestProblem, TypeManifestResult } from './typeManifest.ts';
