# Implementation Plan — Phase 3 (`chromium-type-phase3`)

## Packet Breakdown

### Packet P3.1 — `@codkit/type-api` Contract & Generic Engine `upstreamBase.ts`
- **Files:**
  - Create `packages/type-api/src/upstreamBase.ts` (`UpstreamBaseArea`, `UpstreamBasePlan`, `UpstreamBaseContext`, `UpstreamBasePatchSpec`, `UpstreamBaseFileRewrite`, `UpstreamBaseCheck`, `UpstreamBaseDeltaContext`, `UpstreamBaseDeltaProblem`).
  - Edit `packages/type-api/src/layers.ts` (add optional `treeDir?`, `readGitFile?`, `gitPathExists?` to `ExplainPathContext`).
  - Edit `packages/type-api/src/projectType.ts` & `packages/type-api/src/index.ts` (export `upstreamBase` types, add optional `upstreamBase?: UpstreamBaseArea` to `ProjectType`, validate `typeof type.upstreamBase.plan === 'function'` in `projectTypeProblems`; keep `contractVersion: 1`).
  - Create `packages/codkit/src/lib/upstreamBase.ts` (`<= 520` lines, with line 1 `/** @scope spec://codkit/modules/codkit/PROP-008#UPSTREAM-BASE-LAYER */`):
    - `UPSTREAM_BASE_STAMP_VERSION = 1` (`codkitUpstreamBase: 1` at `<git-dir>/codkit/upstream-base.json`);
    - `UPSTREAM_BASE_BRANCH_PREFIX = 'codkit/upstream-base/'`;
    - Plan validator (`baseKey` safe git ref component, `authorName`/`authorEmail` no `\r\n\0<>`, `externalRepos` valid `//<rel>` + 40-hex SHA, `targetPath` via `repoRelativePathProblem`);
    - `createUpstreamBaseContext(treeDir, rawPinSha)` using isolated `gitx` (`readGitFile`, `listGitTree`);
    - `ensureUpstreamBase(options)`: plans via `type.upstreamBase.plan(ctx)`, checks stamp + live refs for O(1) cache hit, otherwise initializes a fenced `git init --quiet` scratch dir, applies patches per repo via `git apply --ignore-space-change --ignore-whitespace` (chunked with per-file fallback, handling add-file `--- /dev/null`, delete-file `+++ /dev/null`, C-quoted/timestamped headers, OS-independent executable modes, raw binary bytes, duplicate-target & multi-file refusal) + streams 1 commit per patch + `fileRewrites` (after patches) + child gitlink commit via `writeHistory` (`git fast-import`, zero `Change-Id:`), updates `refs/heads/codkit/upstream-base/<baseKey>`, writes stamp (unless `writeStamp: false`), returns `{ active, baseKey, rootTip, childTips, externalRepos, externalPins, warnings, rebuilt }`;
    - `readUpstreamBaseContext(treeDir, rawPinSha, type)` (100% read-only lookup returning cached tips + `externalRepos` + `externalPins` + `fresh: boolean` without mutating refs/stamps);
    - `readUpstreamBaseBlob(treeDir, rawPinSha, type, repo, innerPath)` (100% read-only effective-base blob reader: uses live `effectiveBaseSha` when fresh, or performs a targeted single-file fenced scratch `git apply` / `fileRewrite` lookup when unmaterialized/stale — writing zero refs/objects/stamps);
    - `verifyUpstreamBaseTree(repoDir, ref, expectedTreeSha)` (optional CI sandbox tree-equality cross-check).
  - Create `packages/codkit/test/unit/upstreamBase.test.ts` testing stamp reuse, per-file commit streaming, zero `Change-Id:`, whitespace-tolerant patch apply, add/delete/mode/binary patches, duplicate target & multi-file refusal, child gitlink base commit, read-only `readUpstreamBaseBlob`, and tree-equality cross-check.
- **Verification:** `npm run typecheck && npx vitest run packages/type-api packages/codkit/test/unit/upstreamBase.test.ts`.

### Packet P3.2 — Wire `upstreamBase` & `externalRepos` Across Core Engines
- **Files:**
  - `packages/codkit/src/lib/treeCache.ts`: add optional `upstreamBaseSha?: string` to `TreeCache` and `TreeMark` + require exact `expectedUpstreamBaseSha` match in `fastPathConditions` / `fastPathOk` when `type.upstreamBase` is present (missing/stale stamp or live ref -> explicit fast-path miss; omitted when undefined -> byte-identical for single-layer types).
  - `packages/codkit/src/lib/subrepoPin.ts`: accept optional `externalPins?: ReadonlyMap<string, string>` in `resolveChildPinSha` / `tryResolveChildPinSha`.
  - `packages/codkit/src/lib/subrepoSync.ts` (keep `<= 600` lines; extract helper if needed): accept optional `effectiveChildBaseShas`, `externalPins`, `externalRepos`, and union `upstreamBase`-touched `160000` child repos into `collectPlanChildRepos`, `buildSubrepoBranches`, `checkoutBuiltSubrepos`, and `buildSubrepoFastPathChecks`; skip `externalRepos` in `gitlinkUpdateCommit`.
  - `packages/codkit/src/lib/subrepoIndex.ts`: exclude `upstreamBase`-touched child repos (unioned active repos) and `externalRepos` from dormant scanning.
  - `packages/codkit/src/lib/syncEngine.ts`:
    - Resolve/build `upstreamBase` (`ensureUpstreamBase` in non-dryRun `load`, `readUpstreamBaseContext` + `readUpstreamBaseBlob` in `dryRun`), compute `effectiveRootBaseSha`, `effectiveChildBaseShas`, `externalPins`, `externalRepos`, and unioned active child repos;
    - Add `externalRepos` paths to managed `info/exclude` block (so `/brave/` stays excluded in `src`);
    - Pass `effectiveRootBaseSha` / `effectiveChildBaseShas` / `externalPins` / `externalRepos` to `foreignCommits` (including `forceApply`, `dryRun && discardWorktreeEdits`, `discard`), `buildGeneratedBranch`, `buildAppliedTips` (with `writeStamp: false`), `driftDirty`, `overlayMaterializationClassifier`, and `writeTreeMark` / `writeTreeCache`;
    - Emit `upstreamBase.warnings` via `out.warn`.
  - `packages/codkit/src/lib/treeIdentity.ts`: add `'upstream-base'` to `TreeCheckId` / `CHECK_NAMES` and run optional `type.upstreamBase?.verifyTree` in `checkTree` right after family fingerprints, mapping `errorCode` (`PIN-UNREACHABLE` | `NOT-UPSTREAM` | `CONFIG`).
  - `packages/codkit/src/lib/driftGuard.ts`: pass `effectiveChildBaseShas` and `externalPins` into child `foreignCommits` checks.
  - `packages/codkit/src/lib/saveEngine.ts`, `packages/codkit/src/lib/subrepoSave.ts`, `packages/codkit/src/lib/syncMerge.ts`, `packages/codkit/src/commands/sync.ts`, `packages/codkit/src/lib/syncRecovery.ts`, `packages/codkit/src/commands/markerNew.ts`, `packages/codkit/src/lib/workspaceFinish.ts`: resolve `effectiveRootBaseSha`, `effectiveChildBaseShas`, `externalPins`, and `externalRepos` so extraction, `loadedFrom`, `reproducesTreeState`, two-way `sync`, `marker new`, and `workspace finish` operate cleanly against `effectiveBaseSha`.
  - `packages/codkit/src/lib/verifyEngine.ts` (including `runStagedFast`): validate patches & completeness against `effectiveBaseSha` (using read-only `readUpstreamBaseBlob` fallback when `upstream-base` is not yet materialized), invoke `type.upstreamBase?.verifyDelta`, and propagate warnings.
  - `packages/codkit/src/lib/explainEngine.ts` & `packages/codkit/src/commands/explain.ts`: pass `treeDir`, `readGitFile`, `gitPathExists` into `LayersArea.explainPath`, pass `externalPins` to `tryResolveChildPinSha`, classify `rawPinSha..effectiveBaseSha` (and `Codkit-Upstream-Layer:`) commits as `'upstream-layer'`, and classify `effectiveBaseSha..HEAD` commits by matching `Codkit-Artifact:` trailers against loaded delta IDs before `classifyGeneratedSubject`.
  - `packages/codkit/src/commands/status.ts` & `packages/codkit/src/lib/ciEngine.ts`: pass `effectiveBaseSha`, `effectiveChildBaseShas`, `externalPins`, and `externalRepos` to `foreignCommits`, `buildSubrepoFastPathChecks`, `driftDirty`, `scanDormantSubrepos`, `buildGeneratedTips`, and `effectiveDiffStep`.
  - `packages/codkit/src/lib/cause.ts`, `packages/codkit/src/lib/forecast.ts`, `packages/codkit/src/lib/upgradeAnalysis.ts`, `packages/codkit/src/lib/subrepoClassify.ts`, `packages/codkit/src/lib/cycleClassify.ts`, `packages/codkit/src/lib/cycleMaterialize.ts`:
    - Add optional `targetType?: ProjectType` (and optional `effectiveOldPin`, `effectiveNewPin`, `targetExternalPins`) to `UpgradeAnalysisOptions` / `ForecastOptions`;
    - Handle non-ancestor `oldEffectiveBase -> newEffectiveBase` (and upstream-layer-dropped-patch diffs) gracefully by returning `{ sha: newEffectivePin, approx: true }` instead of throwing `CK-E-ARTIFACT-BROKEN` or `CK-E-INTERNAL`;
    - In `cycleMaterialize.ts`, build on `effectiveNewPin` / `effectiveChildBaseShas` / `externalPins`, skip `160000` gitlink staging for `externalRepos`, and pass `externalRepos` to `writeExclude`.
  - `packages/codkit/test/unit/engineBlindness.test.ts`: add Brave family tokens (`brave-core`, `chromium_src`, `plaster`, `is_brave_origin_branded`, `\\.repositories\\.cfg`) to `FAMILY_DICTIONARY`.
- **Verification:** `npm run typecheck && npx vitest run packages/codkit/test/unit/engineBlindness.test.ts packages/codkit/test/unit/upstreamBase.test.ts packages/codkit/test/e2e/subrepoMultiRepo.test.ts packages/codkit/test/e2e/subrepoWorkspaceCycle.test.ts`.

### Packet P3.3 — Create `@codkit/type-brave` Package (`packages/type-brave/`) & Workspace Wiring
- **Files (every file `<= 450` lines, importing ONLY `@codkit/type-api`, `zod`, `node:*`):**
  - `packages/type-brave/package.json`, `tsconfig.json`, `tsconfig.runtime.json`, `vitest.config.ts`, `type-manifest.json`, `npm-shrinkwrap.json`, `README.md`, `LICENSE.md`.
  - `packages/type-brave/src/configSchema.ts` (`BraveTypeConfig`, `BRAVE_TAG_PATTERN`, `BRAVE_ORIGIN_DECOMMERCIALIZE_ARGS`).
  - `packages/type-brave/src/identity.ts` (Chromium Stable 4-part tag + fingerprints).
  - `packages/type-brave/src/layout.ts` (`ownRoot`, `protectNestedGitRepos: true`, auto-includes `//brave` in `patchedRepos`, cleanup whitelist preserving `/brave/`, `/out/`, `/out*/`, `/.gclient*`, `/.cipd/`, `/.depot_tools/`, `maxTouchedUpstreamFiles`).
  - `packages/type-brave/src/bravePatches.ts` (pure-Git parser for `patches/.repositories.cfg`, `.patch` target extraction, unlisted patch directory detector, `chrome/VERSION` updater, `brave-core` Plaster + `chromium_src` path helpers).
  - `packages/type-brave/src/upstreamBase.ts` (`makeUpstreamBase(config)` implementing `UpstreamBaseArea`: `plan`, `verifyTree`, `verifyDelta`).
  - `packages/type-brave/src/layers.ts` (`makeLayers(config)`: `explainPath` reporting `upstream-patch`, `upstream-plaster`, `upstream-shadow`, `shadow-override`; `verifyOwn` shadow-root checks).
  - `packages/type-brave/src/build.ts` (Origin-first `write-args-gn.mjs` & `brave-gclient-sync.mjs` builders, `cycleGates`, multi-language gtest/Python/TS guard-test extractor, `dependencyProofForTree`).
  - `packages/type-brave/src/advisory.ts` (8 readers: 4 Chromium + `brave-version`, `brave-origin-flags`, `brave-repositories-cfg`, `brave-network-endpoints`).
  - `packages/type-brave/src/licensing.ts` (`upstreamPreserving`: Chromium `LICENSE` BSD-3-Clause + `brave/LICENSE` MPL-2.0).
  - `packages/type-brave/src/conventions.ts`, `generators.ts`, `standards.ts`, `index.ts`.
  - `packages/type-brave/bin/write-args-gn.mjs` & `packages/type-brave/bin/brave-gclient-sync.mjs`.
  - `packages/type-brave/test/typeBrave.test.ts`.
- **Workspace wiring:**
  - `package.json` (`runtime:build`, `typecheck`), `packages/codkit/package.json` (`"@codkit/type-brave": "1.3.0"`), `packages/codkit/config/type-registry.json` (add `brave` -> `@codkit/type-brave`), `tools/build-npm-package.mjs` (derive expected type count from `config/type-registry.json` instead of hardcoding `6`), `conform.toml`, `packages/codkit/test/e2e/types.test.ts`, `packages/codkit/test/unit/typeRegistry.test.ts`, `tools/test/npm-package.test.mjs`.
  - Every new `.ts` file under `packages/type-brave/src` starts with `/** @scope spec://codkit/... */`.
- **Verification:** `npm install --offline --ignore-scripts --no-audit --no-fund` (verify `node_modules/@codkit/type-brave` workspace symlink exists), then `npm run runtime:build && npm run typecheck && npx vitest run packages/type-brave packages/codkit/test/e2e/types.test.ts packages/codkit/test/unit/typeRegistry.test.ts`.

### Packet P3.4 — Fork-over-Fork Real-Git E2E Suite
- **Files:**
  - Create `packages/codkit/test/e2e/braveFixture.ts` (`<= 280` lines): creates real-Git Chromium `src` + `v8` gitlink + `src/brave` (`brave-core`) with `package.json` (`config.projects.chrome.tag`), `LICENSE`, `patches/.repositories.cfg`, `patches/chrome-browser-about_flags.cc.patch`, `patches/v8/foo.cc.patch`, `patches/third_party/tflite/src/dead.patch` (unlisted!), `rewrite/chrome/browser/about_flags.cc.yaml` (Plaster), `chromium_src/chrome/browser/about_flags.cc`, `components/brave_origin/buildflags/buildflags.gni`, `browser/net/brave_network_audit_allowed_lists.h`.
  - Create `packages/codkit/test/e2e/braveForkOverFork.test.ts` (`<= 420` lines):
    1. `check-tree` passes on matched pair & refuses mismatched `chrome.tag` or missing `brave.sha`;
    2. `load` builds `codkit/upstream-base/<baseKey>` (per-file commits, 0 `Change-Id:`, reports unlisted `patches/third_party/tflite/src`, applies `chrome/VERSION` commit), builds `codkit/applied/<pin>` on `src`, `v8`, and `src/brave`, leaves `git status` 100% clean across all 3 repos;
    3. `marker new` + `save` on Brave-patched `chrome/browser/about_flags.cc` (diff contains ONLY our lines!), on `v8/foo.cc` (`# repo: //v8`), and on `brave/browser/custom.cc` (`# repo: //brave`) -> `verify` 0 violations;
    4. `codkit explain chrome/browser/about_flags.cc --json` lists `upstream-patch`, `upstream-plaster`, `upstream-shadow`, `patch`, AND offline `git blame` separates `upstream`, `upstream-layer`, and `patch`;
    5. Collision guards: editing Plaster-owned `brave/patches/chrome-browser-about_flags.cc.patch` refused by `verify`; adding `delta/own/chromium_src/chrome/browser/about_flags.cc` colliding with `brave/chromium_src/...` refused by `verify`;
    6. Brave-only bump (same Chromium pin, new `brave.sha`) invalidates fast path and rebuilds cleanly;
    7. Measured Chromium + Brave major upgrade dry run (`forecast` / `analyzeUpgrade` across Brave context-churned patch) merges cleanly with 0 false conflicts and records elapsed ms;
    8. Single-repo SHA byte-identity regression lock (unchanged for `@codkit/type-chromium` / single-layer types).
- **Verification:** `npm run runtime:build && npx vitest run packages/codkit/test/e2e/braveForkOverFork.test.ts`.

### Packet P3.5 — Specs, Public Formats, Docs, and Full Regression Floor
- **Files:**
  - Create `vibevm/vibespecs/modules/brave/PROP-001-brave-type.xml` (matching `modules/chromium/PROP-001-chromium-type.xml`, no `INDEX.md`).
  - Update `vibevm/vibespecs/modules/codkit/PROP-006-state-and-inventory.xml` (`UPSTREAM-BASE-STAMP` + optional `TreeMark.upstreamBaseSha`), `PROP-007-cli.xml` (`explain` `upstream-layer` attribution), `PROP-008-engines.xml` (`UPSTREAM-BASE-LAYER`), `PROP-016-project-types.xml` (`TYPE-AREA-UPSTREAM-BASE`, `TYPE-BRAVE`), `vibevm/vibespecs/modules/codkit/public-formats.json` (`upstream-base` v1 -> `spec://codkit/modules/codkit/PROP-006#UPSTREAM-BASE-STAMP`).
  - Run Prettier, `npm run runtime:build`, `node tools/generate-codkit-docs.mjs`, `vibe bin exec typescript-ai-native -- specmap`.
- **Full Floor Verification:**
  - `npm run format:check && npm run formats:check && npm run types:check && npm run typecheck && npm run runtime:check && npm run trace:check && npm run docs:check && npm run mirror:test && npm run supply:check`
  - `npm test` (full workspace suite)
  - `npm run kit && npm run release:npm -- --smoke-test` (`7/7 types verified`)
  - `npm run ai-native:structural` (`specmap --check` clean, 0 new `conform` findings)
  - Live read-only checks on VCode (`252/0`), `runpm-patch`, and `/data/chromium/src`
  - Present **Owner Gate 3** preview and STOP.
