# Contract — Phase 3: Fork-over-Fork (`@codkit/type-brave` + Generic `UpstreamBaseArea`)

**Campaign:** `chromium-type-phase3`
**Repository:** `/fast/git/sbt/codkit`
**Base commit:** `8b105cf` (Phase 1 + Phase 2 committed on `main`)
**Owner decisions:**
- Base for VibeVM Browser: Brave (commercial features removed via `is_brave_origin_branded` / GN args first, patches only for what remains) on Chromium Stable channel; plain Chromium (`@codkit/type-chromium`) remains first-class and unaffected.
- Engine stays 100% blind to Brave (`PROP-016 ##TYPE-ENGINE-IS-BLIND`); `@codkit/type-brave` imports only `@codkit/type-api`, `zod`, and `node:*`.
- Zero third-party Node/npm/Python toolchain execution in `codkit load` / `save` / `verify` / `explain` / `forecast` / `cycle`.
- All new `.ts` files stay `<= 600` lines (`conform.toml`).

---

## 1. Public Contract Additions (`@codkit/type-api`, backward-compatible with `contractVersion: 1`)

1. **Optional `ProjectType.upstreamBase?: UpstreamBaseArea`** (`packages/type-api/src/upstreamBase.ts`, exported from `@codkit/type-api`):
   - `plan(ctx: UpstreamBaseContext): UpstreamBasePlan` — pure data + read-only git lookups via `ctx.readGitFile` / `ctx.listGitTree`. Returns:
     - `baseKey`: deterministic branch key (`refs/heads/codkit/upstream-base/<baseKey>`);
     - `layerName`: commit subject prefix (`"<layerName>: <targetPath>"`);
     - `authorName`, `authorEmail`: deterministic author identity for upstream-base commits;
     - `layerPin`: secondary upstream pin string (`Codkit-Upstream-Base-Pin:` trailer);
     - `planDigest`: SHA-256 over all layer inputs (secondary pin + sorted patches + file rewrites + external repos);
     - `externalRepos`: excluded nested Git repositories (e.g. `//brave` at `brave.sha`) that live inside the fork tree via `info/exclude` rather than `160000` gitlinks;
     - `repos`: ordered per-repo patch + non-patch file-rewrite specs (`targetPath`, `id`, `patchBytes` / `bytes`, `mode`);
     - `warnings`: non-fatal upstream-layer diagnostics (e.g. unlisted patch directories missing from `.repositories.cfg`).
   - `verifyTree?(ctx: UpstreamBaseContext): readonly UpstreamBaseCheck[]` — read-only secondary-upstream identity checks executed by `checkTree` after family fingerprints under `TreeCheckId = 'upstream-base'`. Each `UpstreamBaseCheck` carries `{ ok, name, detail, hint?, errorCode?: 'PIN-UNREACHABLE' | 'NOT-UPSTREAM' | 'CONFIG' }`.
   - `verifyDelta?(ctx: UpstreamBaseDeltaContext): readonly UpstreamBaseDeltaProblem[]` — read-only upstream-layer collision checks executed by `verifyEngine` (e.g. hand-editing Plaster-owned `.patch`, or shadow override colliding with `brave/chromium_src`).
   - `projectTypeProblems` validates `typeof type.upstreamBase.plan === 'function'` when `upstreamBase` is present.
2. **Optional read-only context on `ExplainPathContext`** (`packages/type-api/src/layers.ts`):
   - `treeDir?: string | null`
   - `readGitFile?: (repoDir: string, ref: string, path: string) => Uint8Array | null`
   - `gitPathExists?: (repoDir: string, ref: string, path: string) => boolean`
   - Enables `LayersArea.explainPath` to report upstream-layer artifacts (Brave `.patch`, Plaster `rewrite/*.yaml`, `brave/chromium_src`) completely offline from `brave.sha`.

---

## 2. Engine Guarantees (`packages/codkit`)

1. **Pure-Git deterministic `upstream-base` materializer (`packages/codkit/src/lib/upstreamBase.ts`):**
   - Validates `UpstreamBasePlan` fields before invoking Git (`baseKey` safe ref component, `authorName`/`authorEmail` no `\r\n\0<>`, `externalRepos` valid `//<rel>` + 40-hex SHA, `targetPath` via `repoRelativePathProblem`).
   - Initializes a fenced `git init --quiet` scratch directory (preventing enclosing `.git` discovery since `gitx` strips `GIT_CEILING_DIRECTORIES`), extracts clean `repoRawPinSha` files as raw `Uint8Array` bytes, and applies each repo's `patches` via `git apply --ignore-space-change --ignore-whitespace` (zero `--3way`, zero working-tree mutation, chunked with per-file fallback for exact error reporting).
   - Correctly handles add-file (`--- /dev/null` -> `+++ b/<path>`), delete-file (`+++ /dev/null` -> `writeHistory` `{ path, remove: true }`), C-quoted and `\t<timestamp>` diff headers, OS-independent file modes (`new mode` / `new file mode` else `pinEntry.mode`), binary patches (raw bytes), duplicate target path refusal, and multi-file `.patch` refusal (`CK-E-ARTIFACT-BROKEN`).
   - Streams **one commit per patch file**, followed by explicit commits for `fileRewrites` (e.g. `chrome/VERSION`) into a single `git fast-import` process per repo on `refs/heads/codkit/upstream-base/<baseKey>`:
     - Subject: `<layerName>: <targetPath>`
     - Trailers: `Codkit-Upstream-Layer: <id>` and `Codkit-Upstream-Base-Pin: <layerPin>`
     - **NEVER emits `Change-Id:`** (Chromium `LASTCHANGE` invariant).
   - For touched child repos (`160000` gitlinks), builds child `codkit/upstream-base/<baseKey>` first, then appends `<layerName>: update subrepo gitlinks` on root `codkit/upstream-base/<baseKey>`.
   - Writes disposable cache stamp `<git-dir>/codkit/upstream-base.json` (`codkitUpstreamBase: 1`, registered in `public-formats.json` under `PROP-006#UPSTREAM-BASE-STAMP`), skipped when `writeStamp: false` (for historical `buildAppliedTips` in `ci --effective-diff`). Reuses the existing `codkit/upstream-base/<baseKey>` ref in O(1) when `(baseKey, rawPinSha, planDigest, rootTip, childTips)` all match live refs.
   - Provides a 100% read-only `readUpstreamBaseBlob(treeDir, rawPinSha, type, repo, innerPath)` helper so read-only commands (`load --dry-run`, `verify`, `runStagedFast`, `forecast`) accurately read effective base bytes even on a fresh clone or post-Brave-bump tree before `codkit load`, without writing any ref, object, or stamp.
   - Exposes `verifyUpstreamBaseTree(repoDir, branchRef, expectedTreeSha)` for optional CI cross-check against Brave's sandbox `apply_patches`.
2. **External excluded nested repos (`externalRepos`, e.g. `//brave`) and `upstreamBase`-touched `160000` child repos:**
   - Every `upstreamBase`-touched `160000` child repo (e.g. `//v8` in `.repositories.cfg`) is unioned into the active child-repo set for `syncEngine` (`collectPlanChildRepos`, `checkoutBuiltSubrepos`, `buildSubrepoFastPathChecks`), `driftGuard`, `saveEngine`, `verifyEngine`, `status`, `subrepoIndex` exclusion, and `TreeMark.subrepos`, so it is ALWAYS checked out deepest-first before `src` even when omitted from `typeConfig.patchedRepos`.
   - `externalRepos` (e.g. `//brave`) are excluded in root `src`'s managed `info/exclude` block (`/brave/`), resolved via `externalPins` (never looked up as `160000` gitlinks in `src`), and skipped by `gitlinkUpdateCommit` and `cycleMaterialize` gitlink staging.
   - Otherwise `externalRepos` behave identically to Phase 2 `patchedRepos`: own `codkit/applied/<pin>` branch, clean `git -C src/brave status`, `# repo: //brave` in `.ckpatch`, `status`/`save`/`sync`/`marker new`/`verify`/`explain`/`ci --effective-diff`/`forecast`/`cycle`.
   - `workspaceRemove` keeps fail-closed refusal on excluded `externalRepos` (documented as intentional protection against removing an unlinked nested user repository).
3. **Effective base integration across all engines:**
   - `syncEngine` (`load` + `buildAppliedTips` + `forceApply` + `discard`): builds/reuses `upstream-base` (non-dryRun) or reads via `readUpstreamBaseBlob` (`dryRun`), builds `codkit/applied/<pin>` on top of `effectiveRootBaseSha` (and per-child `effectiveChildBaseSha`), records optional `upstreamBaseSha` on `TreeMark` and `TreeCache`, and fails `fastPathOk` explicitly when `type.upstreamBase` is present and the stamp/live ref is missing, stale, or disagrees with `cache`/`mark`. `buildSubrepoFastPathChecks` receives both `externalPins` and `effectiveChildBaseShas`.
   - `driftGuard` / `treeCommits` / `workspaceFinish`: `foreignCommits` walks from `effectiveBaseSha` (and per-child `effectiveChildBaseSha` / `externalPins`) so upstream-base commits are never flagged as foreign work or `CK-E-TREE-HEAD` anomalies.
   - `saveEngine` / `subrepoSave` / `syncMerge` / `commands/sync` / `syncRecovery` / `commands/markerNew`: resolve `effectiveRootBaseSha`, `effectiveChildBaseShas`, `externalPins`, and `externalRepos` so patch generation, `loadedFrom`, `reproducesTreeState`, and `marker new` all operate against `effectiveBaseSha`.
   - `verifyEngine` (including `runStagedFast`): validates patches & completeness against `effectiveBaseSha` (via `readUpstreamBaseBlob` fallback when read-only on a fresh clone), runs `upstreamBase.verifyDelta`, and emits upstream-layer warnings (unlisted patch dirs).
   - `explainEngine`: passes `externalPins` to `tryResolveChildPinSha`, attributes `rawPinSha..effectiveBaseSha` (or `Codkit-Upstream-Layer:` commits) to `layer: "upstream-layer"` in offline `git blame`, attributes `effectiveBaseSha..HEAD` by inspecting `Codkit-Artifact:` trailers against loaded delta IDs (so real `codkit: CK-...` patch commits report `layer: "patch"`, not `"codkit-generated"`), and `<= rawPinSha` to `upstream`.
   - `upgradeAnalysis` / `forecast` / `subrepoClassify` / `cycleClassify` / `cycleMaterialize`: accept optional `targetType` / target effective base options (`--target-layer-ref` or library `targetType`), handle non-ancestor `oldEffectiveBase -> newEffectiveBase` causes gracefully (`{ sha: newEffectivePin, approx: true }` instead of throwing `CK-E-ARTIFACT-BROKEN` or `CK-E-INTERNAL`), and in `cycleMaterialize` start from `effectiveNewPin`/`effectiveChildBaseShas`/`externalPins`, skip `160000` gitlinks for `externalRepos`, and preserve `externalRepos` in `writeExclude`.
   - `engineBlindness.test.ts`: adds Brave family tokens (`brave-core`, `chromium_src`, `plaster`, `is_brave_origin_branded`, `\\.repositories\\.cfg`) to `FAMILY_DICTIONARY` to guarantee zero leakage into `packages/codkit/src`.
4. **Zero regression on existing types:**
   - When `type.upstreamBase === undefined`, `effectiveBaseSha === localPinSha`, `TreeMark`/`TreeCache` omit `upstreamBaseSha`, and all 6 existing types (`vscode`, `generic`, `theia`, `vscode-extension`, `npm-package`, `chromium`) produce byte-identical generated branch SHAs.

---

## 3. Official Project Type `@codkit/type-brave` (`packages/type-brave/`, `id: "brave"`)

1. **`configSchema` (`BraveTypeConfig`):**
   - `ownRoot`: owned directory inside `src` (refusing reserved Chromium/Brave top-level dirs including `brave`, `chrome`, `content`, `v8`, `third_party`, `out`, `.git`);
   - `brave`: `{ dir: string (default "brave"), tag: string (e.g. /^v?\d+\.\d+\.\d+$/), sha: 40-hex, anchorCommit?: 40-hex, applyVersionUpdate?: boolean (default true) }`;
   - `patchedRepos?`: extra `//<rel>` DEPS repos (`//brave` is always included automatically; repos declared in `patches/.repositories.cfg` are handled by `upstreamBase` and supported seamlessly);
   - `shadowRoot?`, `maxTouchedUpstreamFiles?`, `originProfile?: boolean` (default `true` — merges `BRAVE_ORIGIN_DECOMMERCIALIZE_ARGS` as base defaults under user `gn.args`), `gn?` (`outDir`, `args`, `cycleGates`), `cleanupWhitelist?`, `licensing?`.
2. **Identity & `verifyTree`:**
   - Primary pin tag pattern: 4-part Chromium Stable tag `^\d+\.\d+\.\d+\.\d+$` (`chrome/VERSION`, `DEPS`, `.gn`, `BUILD.gn`, `chrome`);
   - `upstreamBase.verifyTree`: verifies `src/<brave.dir>` is a git repo containing `brave.sha` (and `anchorCommit` if configured), parses `package.json` at `brave.sha`, reads `chrome/VERSION` at `ctx.rawPinSha` via `ctx.readGitFile` (never from disk, so post-`load` `chrome/VERSION` rewrites never contradict `checkTree`), verifies `config.projects.chrome.tag` equals that raw pin `chrome/VERSION`, and validates `patches/.repositories.cfg`.
3. **Pure-Git Brave `upstreamBase.plan`:**
   - Parses `patches/.repositories.cfg` at `brave.sha` (rejecting `..`, duplicates, missing `//`).
   - Scans `patches/` at `brave.sha` to detect and report any unlisted patch directory (such as `patches/third_party/tflite/src`) as an explicit warning — never silently skipped.
   - For each listed repository in `.repositories.cfg` order, reads every `.patch` in `patches/<repoRel>/` (byte-sorted), extracts the canonical target path from `--- a/<path>` / `+++ b/<path>`, and builds `UpstreamBasePatchSpec`.
   - When `applyVersionUpdate !== false`, reads `package.json#version` at `brave.sha` and `chrome/VERSION` at `ctx.rawPinSha`, and emits an explicit `brave/version-update` `fileRewrite` that preserves valid numeric `MAJOR` / `MINOR` / `BUILD` / `PATCH` lines (keeping Chromium `MAJOR` and setting `MINOR`/`BUILD`/`PATCH` from Brave's 3-part version, matching Brave's `version.py` so disk `checkFingerprints` always passes).
4. **Collision guards & `explainPath`:**
   - `explainPath`: inspects `src/<brave.dir>` at `brave.sha` (offline via `readGitFile`/`gitPathExists`) to report:
     - `upstream-patch`: `brave/patches/<flattened>.patch`
     - `upstream-plaster`: `brave/rewrite/<path>.yaml`
     - `upstream-shadow`: `brave/chromium_src/<path>`
     - `shadow-override`: `delta/own/<shadowRoot>/<path>` (if present)
   - `verifyDelta`:
     - Refuses a `.ckpatch` targeting `brave/patches/.../*.patch` whose source has a `brave/rewrite/<path>.yaml` (Plaster-owned patch collision);
     - Refuses a `delta/own/<shadowRoot>/<path>` override when `brave/chromium_src/<path>` already exists at `brave.sha` (single-root `chromium_src` collision).
5. **Origin decommercialization preset & build helpers:**
   - Exports `BRAVE_ORIGIN_DECOMMERCIALIZE_ARGS` (`is_brave_origin_branded = true` + explicit `enable_brave_rewards = false`, `enable_brave_ads = false`, `enable_brave_wallet = false`, `enable_ai_chat = false`, `enable_local_ai = false`, `enable_brave_news = false`, `enable_brave_vpn = false`, `enable_tor = false`, `enable_brave_talk = false`, `enable_playlist = false`, `enable_speedreader = false`, `enable_brave_wayback_machine = false`, `enable_web_discovery = false`, `enable_psst = false`, `enable_brave_education = false`, `enable_brave_stats_updater = false`).
   - Ships `bin/write-args-gn.mjs` (atomic deterministic `args.gn` writer with Origin defaults + user overrides) and `bin/brave-gclient-sync.mjs` (writes 2-solution `managed: False` `.gclient` for `src` and `src/brave`, refuses dirty trees across `src` + `src/brave` + patched children, detaches `HEAD` on `src` and children before `gclient sync --no-history --nohooks` + `runhooks`, never lets gclient touch `src/brave`'s HEAD, fails loudly on any `saved-by-gclient-*` branch).
   - Multi-language guard-test extractor (gtest C++/ObjC++, Python, TS/JS) and `gn.cycleGates` runner via `autoninja`/`ninja`/`siso`.
6. **Advisory & Licensing:**
   - 8 upgrade advisory readers: `chrome-version`, `v8-revision`, `clang-revision`, `rust-revision`, `brave-version` (`brave/package.json`), `brave-origin-flags` (`brave/components/brave_origin/buildflags/buildflags.gni`), `brave-repositories-cfg` (`brave/patches/.repositories.cfg`), and `brave-network-endpoints` (`brave/browser/net/brave_network_audit_allowed_lists.h` — flags Brave service endpoints such as Shields filter lists, component updater, Safe Browsing proxy).
   - `upstreamPreserving` licensing declaring both Chromium `LICENSE` (`BSD-3-Clause`) and `brave/LICENSE` (`MPL-2.0`).

---

## 4. Acceptance Criteria & Regression Floor

1. All 7 official types registered and verified (`vscode`, `generic`, `theia`, `vscode-extension`, `npm-package`, `chromium`, `brave`) in `type-registry.json`, `npm run kit`, and `npm run release:npm -- --smoke-test` (`7/7 types verified`).
2. Real-Git fork-over-fork E2E suite proves:
   - `check-tree` passes on valid Chromium + `brave-core` pair and refuses mismatched `chrome.tag` or missing `brave.sha`;
   - `load` builds deterministic per-file `codkit/upstream-base/<baseKey>` (zero `Change-Id:`, zero Node toolchain) in `src` and `v8`, reports dead unlisted `patches/third_party/tflite/src`, applies our patches on `src`, `v8`, and `src/brave` (`# repo: //brave`), leaves `git status` 100% clean across `src`, `v8`, and `src/brave`;
   - `save` on a Brave-patched Chromium file emits ONLY our lines in `.ckpatch`; `save` on `brave/...` emits `# repo: //brave`;
   - `codkit explain` reports `upstream-patch`, `upstream-plaster`, `upstream-shadow`, `patch`, `shadow-override`, AND offline `git blame` separates `upstream` vs `upstream-layer` vs `patch`;
   - `verify` catches Plaster-owned `.patch` edits and `brave/chromium_src` shadow collisions;
   - Brave-only bump (same Chromium pin) invalidates fast path and rebuilds `upstream-base` + `applied`;
   - Chromium + Brave major upgrade dry run (`forecast` / `cycle` classification with measured timing) cleanly 3-way merges over Brave context-churned patches without false conflicts;
   - Single-repo SHA byte-identity lock proves zero drift for all 6 prior types.
3. Full static & test floor (`format:check`, `formats:check`, `types:check`, `typecheck`, `runtime:check`, `trace:check`, `docs:check`, `mirror:test`, `supply:check`, `npm test`, `npm run kit`, `npm run release:npm -- --smoke-test`, `ai-native:structural` with 0 new `conform` findings) + live read-only checks on VCode, `runpm-patch`, and `/data/chromium/src`.
