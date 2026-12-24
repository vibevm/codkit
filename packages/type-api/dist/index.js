/** @scope spec://codkit/modules/codkit/PROP-016#TYPE-API-STABILITY */
// The public surface of the contract package. A type package imports from here
// and from nowhere else in the tool; the CLI imports a type only through it.
export { CAPABILITIES, isCapability } from './capabilities.js';
export { isSafeRepoPrefix, multiRepoLayoutFields, oneOwnedDirectory } from './layout.js';
export { bmpCodec, codecs as STANDARD_IMAGE_CODECS, icnsCodec, ICNS_PNG_TYPES, icoCodec, pngCodec, svgCodec, xpmCodec } from './imageset/codecs.js';
export { decodeBmp, encodeBmp24, parseBmp } from './imageset/bmp.js';
export { encodeIcns, icnsElementPayloads, parseIcns, pngDimensions } from './imageset/icns.js';
export { encodeIco, icoFramePayloads, icoFrameSetProblem, parseIco } from './imageset/ico.js';
export { nearestPaletteIndex, quantisePalette } from './imageset/palette.js';
export { isSvg, parseSvg } from './imageset/svg.js';
export { encodeXpm, parseXpm } from './imageset/xpm.js';
export { brokenArtifact, isBrokenArtifact } from './refusal.js';
export { decodePng, encodePng, isPng, pngHeader, pngSize, rgba } from './png.js';
export { licensingShapeProblems, treePathProblem } from './licensing.js';
export { OPTIONAL_AREAS, projectTypeProblems } from './projectType.js';
export { TYPE_MANIFEST_VERSION, TYPE_CONTRACT_VERSION, typeManifestSchema, validateTypeManifest } from './typeManifest.js';
