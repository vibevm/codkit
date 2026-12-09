import { describe, expect, it } from 'vitest';
import { projectType as vscodeType } from '@codkit/type-vscode';
import {
	applyOperations,
	parseOverlay,
	renderOverlayTarget,
	restrictedTargetViolations,
	validateNpmDependencyPairs
} from '../../src/lib/layers/overlay.ts';
import type { JsonLike, OverlayVarContext } from '../../src/lib/layers/overlay.ts';
import {
	parseYamlOverlayDocument,
	prunePnpmDependency,
	prunePnpmImporter,
	serializeYamlOverlayDocument,
	updatePnpmDependency
} from '../../src/lib/layers/pnpmPrune.ts';

const context: OverlayVarContext = {
	pinTag: '1.149.0',
	pinSha: 'a'.repeat(40),
	pinDate: '2026-12-01',
	patchSetCommit: 'b'.repeat(40),
	buildDate: '2026-12-01'
};

const metadata = {
	codkitOverlay: 2,
	id: 'CK-build-901',
	type: 'modify',
	category: 'own',
	owner: 'build',
	reason: 'remove or replace upstream dependency',
	link: 'none',
	cause: 'none',
	pin: `1.149.0@${'a'.repeat(40)}`,
	contractTests: ['build.guard.dependencies']
};

const MULTI_DOC_YAML = `lockfileVersion: '9.0'
packageManagerDependencies:
  pnpm:
    specifier: 12.16.0
    version: 12.16.0
packages:
  pnpm@12.16.0:
    resolution: {integrity: sha512-pnpm}
snapshots:
  pnpm@12.16.0: {}
---
lockfileVersion: '9.0'
settings:
  autoInstallPeers: true
importers:
  .:
    dependencies:
      obsolete:
        specifier: 1.0.0
        version: 1.0.0
      shared:
        specifier: ^1.0.0
        version: 1.0.0
      jschardet:
        specifier: 3.1.4
        version: 3.1.4
      local-pkg:
        specifier: workspace:*
        version: link:extensions/local
  web:
    dependencies:
      shared:
        specifier: ^1.0.0
        version: 1.0.0
      jschardet:
        specifier: 3.1.4
        version: 3.1.4
packages:
  jschardet@3.1.4:
    resolution: {integrity: sha512-old-jschardet}
  leaf@1.0.0:
    resolution: {integrity: sha512-leaf}
  obsolete@1.0.0:
    resolution: {integrity: sha512-obsolete}
  old-orphan@1.0.0:
    resolution: {integrity: sha512-orphan}
  private@1.0.0:
    resolution: {integrity: sha512-private}
  shared@1.0.0:
    resolution: {integrity: sha512-shared}
snapshots:
  jschardet@3.1.4: {}
  leaf@1.0.0: {}
  obsolete@1.0.0:
    dependencies:
      private: 1.0.0(shared@1.0.0)
      shared: 1.0.0
  old-orphan@1.0.0: {}
  private@1.0.0(shared@1.0.0):
    dependencies:
      leaf: 1.0.0
  shared@1.0.0: {}
`;

function parsedLock(): { [key: string]: JsonLike } {
	return parseYamlOverlayDocument(MULTI_DOC_YAML, 'pnpm-lock.yaml').document;
}

describe('pnpm YAML parsing and serialization', () => {
	it('preserves a leading packageManagerDependencies YAML document verbatim', () => {
		const parsed = parseYamlOverlayDocument(MULTI_DOC_YAML, 'pnpm-lock.yaml');
		expect(parsed.prefix).toContain('packageManagerDependencies:');
		expect(parsed.document['lockfileVersion']).toBe('9.0');
		const serialized = serializeYamlOverlayDocument(parsed.prefix, parsed.document);
		expect(serialized).toContain('packageManagerDependencies:');
		expect(serialized).toContain('\n---\n');
		const reparsed = parseYamlOverlayDocument(serialized, 'pnpm-lock.yaml');
		expect(reparsed.prefix).toBe(parsed.prefix);
		expect(reparsed.document).toEqual(parsed.document);
	});

	it('handles single-document YAML and rejects invalid or 3-document YAML', () => {
		const single = "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies: {}\n";
		const parsed = parseYamlOverlayDocument(single, 'pnpm-lock.yaml');
		expect(parsed.prefix).toBe('');
		expect(serializeYamlOverlayDocument(parsed.prefix, parsed.document)).not.toContain('---');
		expect(() => parseYamlOverlayDocument('a: [1, 2\n', 'pnpm-lock.yaml')).toThrow('not readable YAML');
		expect(() => parseYamlOverlayDocument('a: 1\n---\nb: 2\n---\nc: 3\n', 'pnpm-lock.yaml')).toThrow('1 or 2 YAML documents');
	});
});

describe('pnpm-prune overlay operation', () => {
	it('prunes only newly orphaned snapshots and packages while preserving shared and pre-existing orphan entries', () => {
		const doc = parsedLock();
		prunePnpmDependency(doc, ['importers', '.', 'dependencies', 'obsolete']);
		const importers = doc['importers'];
		const packages = doc['packages'];
		const snapshots = doc['snapshots'];
		expect(JSON.stringify(importers)).not.toContain('obsolete');
		expect(packages).toEqual({
			'jschardet@3.1.4': { resolution: { integrity: 'sha512-old-jschardet' } },
			'old-orphan@1.0.0': { resolution: { integrity: 'sha512-orphan' } },
			'shared@1.0.0': { resolution: { integrity: 'sha512-shared' } }
		});
		expect(snapshots).toEqual({
			'jschardet@3.1.4': {},
			'old-orphan@1.0.0': {},
			'shared@1.0.0': {}
		});
	});

	it('keeps a package reached by another workspace importer and removes an emptied section', () => {
		const doc = parsedLock();
		prunePnpmDependency(doc, ['importers', '.', 'dependencies', 'obsolete']);
		prunePnpmDependency(doc, ['importers', '.', 'dependencies', 'shared']);
		const packages = doc['packages'];
		expect(JSON.stringify(packages)).toContain('shared@1.0.0');

		prunePnpmDependency(doc, ['importers', 'web', 'dependencies', 'shared']);
		prunePnpmDependency(doc, ['importers', 'web', 'dependencies', 'jschardet']);
		const importers = doc['importers'];
		expect(importers).not.toBeNull();
		if (importers !== null && typeof importers === 'object' && !Array.isArray(importers)) {
			expect(importers['web']).toEqual({});
		}
		expect(JSON.stringify(doc['packages'])).not.toContain('shared@1.0.0');
		expect(JSON.stringify(doc['packages'])).toContain('jschardet@3.1.4');
	});

	it('rejects unsupported lockfile versions and absent direct dependencies', () => {
		const doc = parsedLock();
		doc['lockfileVersion'] = '6.0';
		expect(() => prunePnpmDependency(doc, ['importers', '.', 'dependencies', 'obsolete'])).toThrow('lockfileVersion 9.0 only');

		const valid = parsedLock();
		expect(() => prunePnpmDependency(valid, ['importers', '.', 'dependencies', 'nonexistent'])).toThrow('absent direct dependency');
	});
});

describe('pnpm-update overlay operation', () => {
	const jschardet4 = {
		specifier: '4.0.0',
		version: '4.0.0',
		package: {
			resolution: { integrity: 'sha512-new-jschardet' },
			engines: { node: '>=18' }
		}
	};

	it('keeps old version while another importer still uses it and prunes old version once all importers upgrade', () => {
		const doc = parsedLock();
		updatePnpmDependency(doc, ['importers', '.', 'dependencies', 'jschardet'], jschardet4);
		expect(JSON.stringify(doc['packages'])).toContain('jschardet@3.1.4');
		expect(JSON.stringify(doc['packages'])).toContain('jschardet@4.0.0');
		expect(JSON.stringify(doc['snapshots'])).toContain('jschardet@3.1.4');
		expect(JSON.stringify(doc['snapshots'])).toContain('jschardet@4.0.0');

		updatePnpmDependency(doc, ['importers', 'web', 'dependencies', 'jschardet'], jschardet4);
		expect(JSON.stringify(doc['packages'])).not.toContain('jschardet@3.1.4');
		expect(JSON.stringify(doc['snapshots'])).not.toContain('jschardet@3.1.4');
		expect(JSON.stringify(doc['packages'])).toContain('jschardet@4.0.0');
	});

	it('refuses replacing a package that has transitive dependencies or supplying a replacement with dependencies', () => {
		const doc = parsedLock();
		expect(() =>
			updatePnpmDependency(doc, ['importers', '.', 'dependencies', 'obsolete'], {
				specifier: '2.0.0',
				version: '2.0.0',
				package: { resolution: { integrity: 'sha512-new' } }
			})
		).toThrow('has dependencies');

		expect(() =>
			updatePnpmDependency(doc, ['importers', '.', 'dependencies', 'jschardet'], {
				specifier: '4.0.0',
				version: '4.0.0',
				package: { resolution: { integrity: 'sha512-new' }, dependencies: { extra: '1.0.0' } }
			})
		).toThrow('no dependency edges');
	});

	it('applies non-mutatingly through renderOverlayTarget with multi-document YAML bytes', () => {
		const lockOverlay = parseOverlay(
			{
				...metadata,
				target: 'pnpm-lock.yaml',
				format: 'yaml',
				operations: [
					{
						op: 'pnpm-prune',
						path: ['importers', '.', 'dependencies', 'obsolete'],
						expectUpstream: { specifier: '1.0.0', version: '1.0.0' }
					},
					{
						op: 'pnpm-update',
						path: ['importers', '.', 'dependencies', 'jschardet'],
						value: jschardet4,
						expectUpstream: { specifier: '3.1.4', version: '3.1.4' }
					}
				]
			},
			'delta/overlays/pnpm-lock.yaml.overlay.json'
		);
		const rendered = renderOverlayTarget([lockOverlay], '/unused', 'a'.repeat(40), context, Buffer.from(MULTI_DOC_YAML, 'utf8'));
		expect(rendered.text).toContain('packageManagerDependencies:');
		expect(rendered.text).toContain('\n---\n');
		expect(rendered.text).not.toContain('obsolete@1.0.0');
		expect(rendered.text).toContain('jschardet@4.0.0');
		expect(rendered.text).toContain('jschardet@3.1.4');
	});

	it('supports applyOperations directly without mutating base', () => {
		const base = parsedLock();
		const updated = applyOperations(
			base,
			[
				{ op: 'pnpm-prune', path: ['importers', '.', 'dependencies', 'obsolete'] },
				{ op: 'pnpm-update', path: ['importers', '.', 'dependencies', 'jschardet'], value: jschardet4 }
			],
			context
		);
		expect(JSON.stringify(base)).toContain('obsolete@1.0.0');
		expect(JSON.stringify(updated)).not.toContain('obsolete@1.0.0');
		expect(JSON.stringify(updated)).toContain('jschardet@4.0.0');
	});
});

describe('pnpm manifest/lockfile pairing and VS Code target restrictions', () => {
	const jschardet4 = {
		specifier: '4.0.0',
		version: '4.0.0',
		package: { resolution: { integrity: 'sha512-new-jschardet' } }
	};

	it('validates root, remote and remote/web manifest pairs against pnpm-lock.yaml and remote/pnpm-lock.yaml', () => {
		const rootManifest = parseOverlay(
			{
				...metadata,
				id: 'CK-build-011',
				target: 'package.json',
				operations: [
					{ op: 'remove', path: ['dependencies', '@microsoft/copilot-sdk'], expectUpstream: '2.0.3' },
					{ op: 'set', path: ['dependencies', 'jschardet'], value: '4.0.0', expectUpstream: '3.1.4' }
				]
			},
			'delta/overlays/package.json.overlay.json'
		);
		const rootLock = parseOverlay(
			{
				...metadata,
				id: 'CK-build-012',
				target: 'pnpm-lock.yaml',
				format: 'yaml',
				operations: [
					{
						op: 'pnpm-prune',
						path: ['importers', '.', 'dependencies', '@microsoft/copilot-sdk'],
						expectUpstream: { specifier: '2.0.3', version: '2.0.3' }
					},
					{
						op: 'pnpm-update',
						path: ['importers', '.', 'dependencies', 'jschardet'],
						value: jschardet4,
						expectUpstream: { specifier: '3.1.4', version: '3.1.4' }
					}
				]
			},
			'delta/overlays/pnpm-lock.yaml.overlay.json'
		);
		const remoteManifest = parseOverlay(
			{
				...metadata,
				id: 'CK-build-013',
				target: 'remote/package.json',
				operations: [
					{ op: 'remove', path: ['dependencies', '@microsoft/copilot-sdk'], expectUpstream: '2.0.3' },
					{ op: 'set', path: ['dependencies', 'jschardet'], value: '4.0.0', expectUpstream: '3.1.4' }
				]
			},
			'delta/overlays/remote__package.json.overlay.json'
		);
		const remoteWebManifest = parseOverlay(
			{
				...metadata,
				id: 'CK-build-015',
				target: 'remote/web/package.json',
				operations: [{ op: 'set', path: ['dependencies', 'jschardet'], value: '4.0.0', expectUpstream: '3.1.4' }]
			},
			'delta/overlays/remote__web__package.json.overlay.json'
		);
		const remoteLock = parseOverlay(
			{
				...metadata,
				id: 'CK-build-014',
				target: 'remote/pnpm-lock.yaml',
				format: 'yaml',
				operations: [
					{
						op: 'pnpm-prune',
						path: ['importers', '.', 'dependencies', '@microsoft/copilot-sdk'],
						expectUpstream: { specifier: '2.0.3', version: '2.0.3' }
					},
					{
						op: 'pnpm-update',
						path: ['importers', '.', 'dependencies', 'jschardet'],
						value: jschardet4,
						expectUpstream: { specifier: '3.1.4', version: '3.1.4' }
					},
					{
						op: 'pnpm-update',
						path: ['importers', 'web', 'dependencies', 'jschardet'],
						value: jschardet4,
						expectUpstream: { specifier: '3.1.4', version: '3.1.4' }
					}
				]
			},
			'delta/overlays/remote__pnpm-lock.yaml.overlay.json'
		);

		for (const overlay of [rootManifest, rootLock, remoteManifest, remoteWebManifest, remoteLock]) {
			expect(restrictedTargetViolations(vscodeType, overlay)).toEqual([]);
		}
		expect(() => validateNpmDependencyPairs([rootManifest, rootLock, remoteManifest, remoteWebManifest, remoteLock])).not.toThrow();

		// Unpaired checks
		expect(() => validateNpmDependencyPairs([rootManifest])).toThrow('no matching npm-prune');
		expect(() => validateNpmDependencyPairs([rootLock])).toThrow('no matching remove');
		expect(() => validateNpmDependencyPairs([remoteManifest, remoteLock])).toThrow('no matching manifest version update');
	});

	it('refuses mixing npm and pnpm lockfile overlays in the same directory and enforces format: yaml', () => {
		const manifest = parseOverlay(
			{
				...metadata,
				target: 'package.json',
				operations: [{ op: 'remove', path: ['dependencies', 'obsolete'], expectUpstream: '1.0.0' }]
			},
			'delta/overlays/package.json.overlay.json'
		);
		const npmLock = parseOverlay(
			{
				...metadata,
				target: 'package-lock.json',
				operations: [{ op: 'npm-prune', path: ['packages', '', 'dependencies', 'obsolete'], expectUpstream: '1.0.0' }]
			},
			'delta/overlays/package-lock.json.overlay.json'
		);
		const pnpmLock = parseOverlay(
			{
				...metadata,
				target: 'pnpm-lock.yaml',
				format: 'yaml',
				operations: [
					{
						op: 'pnpm-prune',
						path: ['importers', '.', 'dependencies', 'obsolete'],
						expectUpstream: { specifier: '1.0.0', version: '1.0.0' }
					}
				]
			},
			'delta/overlays/pnpm-lock.yaml.overlay.json'
		);
		expect(() => validateNpmDependencyPairs([manifest, npmLock, pnpmLock])).toThrow('cannot combine');

		const missingFormat = parseOverlay(
			{
				...metadata,
				target: 'pnpm-lock.yaml',
				operations: [
					{
						op: 'pnpm-prune',
						path: ['importers', '.', 'dependencies', 'obsolete'],
						expectUpstream: { specifier: '1.0.0', version: '1.0.0' }
					}
				]
			},
			'delta/overlays/pnpm-lock.yaml.overlay.json'
		);
		expect(restrictedTargetViolations(vscodeType, missingFormat).map((e) => e.message)).toContain(
			'pnpm-lock.yaml is a pnpm lockfile target and must declare "format": "yaml"'
		);
		expect(restrictedTargetViolations(vscodeType, { ...pnpmLock, target: 'product.json' })).toHaveLength(1);
	});
});

describe('pnpm workspace member exclusion (remove-from-array + pnpm-prune-importer)', () => {
	const workspaceYaml = `packages:
  - extensions/git
  - extensions/copilot
  - extensions/copilot/chat-lib
  - scripts
pmOnFail: download
`;

	const workspaceLockYaml = `lockfileVersion: '9.0'
packageManagerDependencies:
  pnpm:
    specifier: 12.16.0
    version: 12.16.0
packages:
  pnpm@12.16.0:
    resolution: {integrity: sha512-pnpm}
snapshots:
  pnpm@12.16.0: {}
---
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      shared-dep:
        specifier: 1.0.0
        version: 1.0.0
      msal:
        specifier: 1.0.0
        version: 1.0.0
  extensions/copilot:
    dependencies:
      copilot-only:
        specifier: 1.0.0
        version: 1.0.0
      '@vscode/copilot-api':
        specifier: ^0.5.2
        version: 0.5.2
      shared-dep:
        specifier: 1.0.0
        version: 1.0.0
    devDependencies:
      copilot-dev:
        specifier: 2.0.0
        version: 2.0.0
  extensions/copilot/chat-lib:
    dependencies:
      '@vscode/copilot-api':
        specifier: ^0.5.2
        version: 0.5.2
      chat-only:
        specifier: 1.0.0
        version: 1.0.0
packages:
  '@vscode/copilot-api@0.5.2':
    resolution: {integrity: sha512-capi}
  chat-only@1.0.0:
    resolution: {integrity: sha512-chat}
  copilot-dev@2.0.0:
    resolution: {integrity: sha512-cdev}
  copilot-only@1.0.0:
    resolution: {integrity: sha512-conly}
  copilot-transitive@1.0.0:
    resolution: {integrity: sha512-ctrans}
  keytar@file:extensions/ms-auth/packageMocks/keytar:
    resolution: {directory: extensions/ms-auth/packageMocks/keytar, type: directory}
  msal@1.0.0:
    resolution: {integrity: sha512-msal}
  shared-dep@1.0.0:
    resolution: {integrity: sha512-shared}
snapshots:
  '@vscode/copilot-api@0.5.2': {}
  chat-only@1.0.0: {}
  copilot-dev@2.0.0: {}
  copilot-only@1.0.0:
    dependencies:
      copilot-transitive: 1.0.0(shared-dep@1.0.0)
  copilot-transitive@1.0.0(shared-dep@1.0.0):
    dependencies:
      shared-dep: 1.0.0
  keytar@file:extensions/ms-auth/packageMocks/keytar: {}
  msal@1.0.0:
    dependencies:
      keytar: file:extensions/ms-auth/packageMocks/keytar
  shared-dep@1.0.0: {}
`;

	it('prunes an entire workspace importer and all newly unreachable snapshots/packages while preserving shared and file: snapshots', () => {
		const doc = parseYamlOverlayDocument(workspaceLockYaml, 'pnpm-lock.yaml').document;
		prunePnpmImporter(doc, ['importers', 'extensions/copilot']);
		expect(JSON.stringify(doc['importers'])).not.toContain('"extensions/copilot":');
		expect(JSON.stringify(doc['packages'])).not.toContain('copilot-only@1.0.0');
		expect(JSON.stringify(doc['packages'])).not.toContain('copilot-transitive@1.0.0');
		expect(JSON.stringify(doc['packages'])).not.toContain('copilot-dev@2.0.0');
		// @vscode/copilot-api still reached by extensions/copilot/chat-lib
		expect(JSON.stringify(doc['packages'])).toContain('@vscode/copilot-api@0.5.2');
		// shared-dep and file: keytar mock still reached by root importer
		expect(JSON.stringify(doc['packages'])).toContain('shared-dep@1.0.0');
		expect(JSON.stringify(doc['packages'])).toContain('keytar@file:extensions/ms-auth/packageMocks/keytar');

		prunePnpmImporter(doc, ['importers', 'extensions/copilot/chat-lib']);
		expect(JSON.stringify(doc['packages'])).not.toContain('@vscode/copilot-api@0.5.2');
		expect(JSON.stringify(doc['packages'])).not.toContain('chat-only@1.0.0');
		expect(JSON.stringify(doc['packages'])).toContain('shared-dep@1.0.0');
		expect(JSON.stringify(doc['packages'])).toContain('keytar@file:extensions/ms-auth/packageMocks/keytar');

		expect(() => prunePnpmImporter(doc, ['importers', '.'])).toThrow('non-root importer');
		expect(() => prunePnpmImporter(doc, ['importers', 'extensions/absent'])).toThrow('absent importer');
	});

	it('validates pnpm-workspace.yaml <-> pnpm-lock.yaml pairing, restrictions and rendering', () => {
		const wsOverlay = parseOverlay(
			{
				...metadata,
				id: 'CK-build-018',
				target: 'pnpm-workspace.yaml',
				format: 'yaml',
				operations: [
					{ op: 'remove-from-array', path: ['packages'], value: 'extensions/copilot' },
					{ op: 'remove-from-array', path: ['packages'], value: 'extensions/copilot/chat-lib' }
				]
			},
			'delta/overlays/pnpm-workspace.yaml.overlay.json'
		);
		const lockOverlay = parseOverlay(
			{
				...metadata,
				id: 'CK-build-011',
				target: 'pnpm-lock.yaml',
				format: 'yaml',
				operations: [
					{ op: 'pnpm-prune-importer', path: ['importers', 'extensions/copilot'], expectUpstream: { $present: true } },
					{ op: 'pnpm-prune-importer', path: ['importers', 'extensions/copilot/chat-lib'] }
				]
			},
			'delta/overlays/pnpm-lock.yaml.overlay.json'
		);

		expect(restrictedTargetViolations(vscodeType, wsOverlay)).toEqual([]);
		expect(restrictedTargetViolations(vscodeType, lockOverlay)).toEqual([]);
		expect(() => validateNpmDependencyPairs([wsOverlay, lockOverlay])).not.toThrow();

		// Unpaired checks
		expect(() => validateNpmDependencyPairs([wsOverlay])).toThrow('no matching pnpm-prune-importer');
		expect(() => validateNpmDependencyPairs([lockOverlay])).toThrow('no matching remove-from-array');

		// Restrictions on pnpm-workspace.yaml
		const noFormat = parseOverlay(
			{
				...metadata,
				target: 'pnpm-workspace.yaml',
				operations: [{ op: 'remove-from-array', path: ['packages'], value: 'extensions/copilot' }]
			},
			'delta/overlays/pnpm-workspace.yaml.overlay.json'
		);
		expect(restrictedTargetViolations(vscodeType, noFormat).map((e) => e.message)).toContain(
			'pnpm-workspace.yaml is a pnpm workspace target and must declare "format": "yaml"'
		);
		const badKey = parseOverlay(
			{
				...metadata,
				target: 'pnpm-workspace.yaml',
				format: 'yaml',
				operations: [{ op: 'set', path: ['pmOnFail'], value: 'ignore' }]
			},
			'delta/overlays/pnpm-workspace.yaml.overlay.json'
		);
		expect(restrictedTargetViolations(vscodeType, badKey)).toHaveLength(1);

		// Render both overlays
		const renderedWs = renderOverlayTarget([wsOverlay], '/unused', 'a'.repeat(40), context, Buffer.from(workspaceYaml, 'utf8'));
		expect(renderedWs.text).toContain('extensions/git');
		expect(renderedWs.text).toContain('pmOnFail: download');
		expect(renderedWs.text).not.toContain('extensions/copilot');

		const renderedLock = renderOverlayTarget([lockOverlay], '/unused', 'a'.repeat(40), context, Buffer.from(workspaceLockYaml, 'utf8'));
		expect(renderedLock.text).toContain('packageManagerDependencies:');
		expect(renderedLock.text).not.toContain('copilot-only');
		expect(renderedLock.text).not.toContain('@vscode/copilot-api');
		expect(renderedLock.text).toContain('keytar@file:extensions/ms-auth/packageMocks/keytar');
	});
});

describe('pnpm-add guarded dependency addition (promotion and explicit transitive closure)', () => {
	const promoLockYaml = [
		"lockfileVersion: '9.0'",
		'importers:',
		'  .:',
		'    dependencies:',
		'      keep-root:',
		'        specifier: ^1.0.0',
		'        version: 1.0.0',
		'  extensions/copilot:',
		'    dependencies:',
		'      copilot-only:',
		'        specifier: 1.0.0',
		'        version: 1.0.0',
		'      "@grpc/grpc-js":',
		'        specifier: 1.14.5',
		'        version: 1.14.5',
		'packages:',
		'  "@grpc/grpc-js@1.14.5":',
		'    resolution: {integrity: sha512-grpc}',
		'  "@grpc/proto-loader@0.8.0":',
		'    resolution: {integrity: sha512-loader}',
		'  "@js-sdsl/ordered-map@4.4.2":',
		'    resolution: {integrity: sha512-map}',
		'  copilot-only@1.0.0:',
		'    resolution: {integrity: sha512-copilot}',
		'  keep-root@1.0.0:',
		'    resolution: {integrity: sha512-keep}',
		'snapshots:',
		'  "@grpc/grpc-js@1.14.5":',
		'    dependencies:',
		'      "@grpc/proto-loader": 0.8.0',
		'      "@js-sdsl/ordered-map": 4.4.2',
		'  "@grpc/proto-loader@0.8.0": {}',
		'  "@js-sdsl/ordered-map@4.4.2": {}',
		'  copilot-only@1.0.0: {}',
		'  keep-root@1.0.0: {}',
		''
	].join('\n');

	it('promotes an upstream package into root before pnpm-prune-importer and preserves its transitive closure', () => {
		const pkgOverlay = parseOverlay(
			{
				...metadata,
				id: 'CK-build-010',
				target: 'package.json',
				operations: [{ op: 'set', path: ['dependencies', '@grpc/grpc-js'], value: '1.14.5', expectUpstream: { $absent: true } }]
			},
			'delta/overlays/package.json.overlay.json'
		);
		const wsOverlay = parseOverlay(
			{
				...metadata,
				id: 'CK-build-018',
				target: 'pnpm-workspace.yaml',
				format: 'yaml',
				operations: [{ op: 'remove-from-array', path: ['packages'], value: 'extensions/copilot' }]
			},
			'delta/overlays/pnpm-workspace.yaml.overlay.json'
		);
		const lockOverlay = parseOverlay(
			{
				...metadata,
				id: 'CK-build-011',
				target: 'pnpm-lock.yaml',
				format: 'yaml',
				operations: [
					{
						op: 'pnpm-add',
						path: ['importers', '.', 'dependencies', '@grpc/grpc-js'],
						value: { specifier: '1.14.5', version: '1.14.5' },
						expectUpstream: { $absent: true }
					},
					{
						op: 'pnpm-prune-importer',
						path: ['importers', 'extensions/copilot'],
						expectUpstream: { $present: true }
					}
				]
			},
			'delta/overlays/pnpm-lock.yaml.overlay.json'
		);

		expect(restrictedTargetViolations(vscodeType, pkgOverlay)).toEqual([]);
		expect(restrictedTargetViolations(vscodeType, lockOverlay)).toEqual([]);
		expect(() => validateNpmDependencyPairs([pkgOverlay, wsOverlay, lockOverlay])).not.toThrow();

		// Unpaired additions are refused in both directions.
		expect(() => validateNpmDependencyPairs([pkgOverlay])).toThrow('no matching pnpm-add');
		expect(() => validateNpmDependencyPairs([wsOverlay, lockOverlay])).toThrow('no matching dependency addition');

		const rendered = renderOverlayTarget([lockOverlay], '/unused', 'a'.repeat(40), context, Buffer.from(promoLockYaml, 'utf8'));
		expect(rendered.text).toContain("'@grpc/grpc-js':");
		expect(rendered.text).toContain("'@grpc/grpc-js@1.14.5':");
		expect(rendered.text).toContain("'@grpc/proto-loader@0.8.0':");
		expect(rendered.text).toContain("'@js-sdsl/ordered-map@4.4.2':");
		expect(rendered.text).not.toContain('copilot-only');
		expect(rendered.text).not.toContain('extensions/copilot');
	});

	it('supports explicit transitive packages/snapshots and refuses incomplete or orphan closures', () => {
		const pkgOverlay = parseOverlay(
			{
				...metadata,
				id: 'CK-build-010',
				target: 'package.json',
				operations: [{ op: 'set', path: ['dependencies', 'brand-new'], value: '2.0.0', expectUpstream: { $absent: true } }]
			},
			'delta/overlays/package.json.overlay.json'
		);
		const lockOverlay = parseOverlay(
			{
				...metadata,
				id: 'CK-build-011',
				target: 'pnpm-lock.yaml',
				format: 'yaml',
				operations: [
					{
						op: 'pnpm-add',
						path: ['importers', '.', 'dependencies', 'brand-new'],
						value: {
							specifier: '2.0.0',
							version: '2.0.0',
							packages: {
								'brand-new@2.0.0': { resolution: { integrity: 'sha512-brandnew' } },
								'brand-sub@1.0.0': { resolution: { integrity: 'sha512-brandsub' } }
							},
							snapshots: {
								'brand-new@2.0.0': { dependencies: { 'brand-sub': '1.0.0' } },
								'brand-sub@1.0.0': {}
							}
						},
						expectUpstream: { $absent: true }
					}
				]
			},
			'delta/overlays/pnpm-lock.yaml.overlay.json'
		);

		expect(restrictedTargetViolations(vscodeType, pkgOverlay)).toEqual([]);
		expect(restrictedTargetViolations(vscodeType, lockOverlay)).toEqual([]);
		expect(() => validateNpmDependencyPairs([pkgOverlay, lockOverlay])).not.toThrow();

		const rendered = renderOverlayTarget([lockOverlay], '/unused', 'a'.repeat(40), context, Buffer.from(promoLockYaml, 'utf8'));
		expect(rendered.text).toContain('brand-new@2.0.0');
		expect(rendered.text).toContain('brand-sub@1.0.0');

		// Missing transitive snapshot fails closed.
		const incomplete = parseOverlay(
			{
				...metadata,
				id: 'CK-build-011',
				target: 'pnpm-lock.yaml',
				format: 'yaml',
				operations: [
					{
						op: 'pnpm-add',
						path: ['importers', '.', 'dependencies', 'brand-new'],
						value: {
							specifier: '2.0.0',
							version: '2.0.0',
							packages: { 'brand-new@2.0.0': { resolution: { integrity: 'sha512-brandnew' } } },
							snapshots: { 'brand-new@2.0.0': { dependencies: { 'missing-dep': '1.0.0' } } }
						},
						expectUpstream: { $absent: true }
					}
				]
			},
			'delta/overlays/pnpm-lock.yaml.overlay.json'
		);
		expect(() => renderOverlayTarget([incomplete], '/unused', 'a'.repeat(40), context, Buffer.from(promoLockYaml, 'utf8'))).toThrow(
			'missing transitive snapshot for missing-dep@1.0.0'
		);

		// Unused orphan package entry fails closed.
		const orphan = parseOverlay(
			{
				...metadata,
				id: 'CK-build-011',
				target: 'pnpm-lock.yaml',
				format: 'yaml',
				operations: [
					{
						op: 'pnpm-add',
						path: ['importers', '.', 'dependencies', 'brand-new'],
						value: {
							specifier: '2.0.0',
							version: '2.0.0',
							packages: {
								'brand-new@2.0.0': { resolution: { integrity: 'sha512-brandnew' } },
								'orphan-pkg@9.9.9': { resolution: { integrity: 'sha512-orphan' } }
							},
							snapshots: { 'brand-new@2.0.0': {} }
						},
						expectUpstream: { $absent: true }
					}
				]
			},
			'delta/overlays/pnpm-lock.yaml.overlay.json'
		);
		expect(() => renderOverlayTarget([orphan], '/unused', 'a'.repeat(40), context, Buffer.from(promoLockYaml, 'utf8'))).toThrow(
			'unused package entry orphan-pkg@9.9.9'
		);
	});
});
