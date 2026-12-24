# PLAN — `chromium-type-phase2` (Multi-Repo DEPS Patching + Progressive Sub-Repo Indexing)

## Architecture & Module Decomposition

To keep every new file well below the 600-line `conform.toml` budget and avoid bloating existing engine files, all multi-repo logic lives in six focused, independently unit-tested modules under `packages/codkit/src/lib/`, with minimal delegation hooks in existing files:

1. `packages/codkit/src/lib/subrepoMap.ts` (~160 lines) — GN repo prefix validation (`//`, `//<rel>`), normalization, `isMultiRepo`, active-repo resolution (union of `layout.patchedRepos` + `# repo:` patches + enclosing parent chains), longest-prefix routing `routeTargetPath`, O(1) `discoverEnclosingChildRepo` (upward `.git` scan bounded by `treeDir`), and `isRootRepo` / `stripRepoPrefix`.
2. `packages/codkit/src/lib/subrepoPin.ts` (~200 lines) — Recursive parent-chain child repo pin resolution (`src -> parent -> child`, supporting up to 3 levels of nested gitlinks) via (1) `git ls-tree <parentSha> -- <relWithinParent>` (`160000`) and (2) `DEPS` parser fallback (`vars` + `Var(...)`), plus `listGitlinkChildren(treeDir, ref)`, pure-FS `resolveGitDir(repoDir)` (handling linked `.git` files), and `findSavedByGclientBranches(repoDir)`.
3. `packages/codkit/src/lib/subrepoSync.ts` (~280 lines) — Partition `Artifact[]` by repo, compute deepest-first execution order (including intermediate parent repos in nested gitlink chains), build & checkout per-child `codkit/applied/<pinKey>` BEFORE `src`'s `moveWorkTree`, write child `TreeMark`, return `SubrepoBuildSummary` (`subrepoTips`, immediate child gitlinks for `src`'s final `codkit: update subrepo gitlinks` commit, `TreeMark.subrepos` map), multi-repo `dryRunPlan` / `restoreDeltaBytes` / `restoreToTip`, and child `fastPathConditions` checks.
4. `packages/codkit/src/lib/subrepoIndex.ts` (~290 lines) — Disposable cache `.codkit/cache/subrepo-index.json` (`codkitSubrepoIndex: 1`, keyed per `treeId`), pure-FS Tier 1 `stat(HEAD, index)` + `HEAD !== gitlinkSha` probe (supporting `.git` directories, `.git` pointer files, and symbolic `HEAD` refs), cold-start-safe Tier 2 bounded time-budget (`<= 200 ms`) progressive sweep with cursor + mtime priority, `--deep` full sweep barrier, and honest partial/full status formatting.
5. `packages/codkit/src/lib/subrepoSave.ts` (~240 lines) — Multi-repo `changesSince` (with `--ignore-submodules=all` on `src` + explicit child scans preventing `EISDIR`), child `foreignCommits` / `treeHeadError` / `assertCommitsHeld`, O(1) dormant-child promotion into `codkit.json#typeConfig.patchedRepos` (via `loadBaseConfig` + `serializeBaseConfig` + config/type reload before `runSync`), child `bytesAtPin` + `# repo:` header integration, and post-save child worktree verification.
6. `packages/codkit/src/lib/subrepoClassify.ts` (~260 lines) — Sub-repo `(oldChildPin, newChildPin)` resolution for `forecast`/`cycle`, unchanged-pin `clean` short-circuit, child-scoped rename detection + 3-way merge classification with `src`-relative path remapping, shallow-child `cause: null` fallback (`shallowSubrepo: true`), and child routing helpers for `cycleMaterialize` & `cycleResolve`.

## Ordered Execution Packets

### Packet P2.1 — `@codkit/type-api` & `@codkit/type-chromium` Multi-Repo Config + `gitHistory` Gitlinks
- **Files:**
  - `packages/type-api/src/layout.ts` — add optional `readonly patchedRepos?: readonly string[]`.
  - `packages/type-chromium/src/configSchema.ts` — add `gnRepoPrefix` validator and optional `patchedRepos`.
  - `packages/type-chromium/src/layout.ts` — expose normalized `patchedRepos` on `LayoutArea`.
  - `packages/type-chromium/src/build.ts` — strip leading `'//'` from each child in `patchedRepos` before passing `--detach-repo <rel>` to `gclient-sync.mjs`.
  - `packages/type-chromium/bin/gclient-sync.mjs` — gate child checks on `existsSync(join(childDir, '.git'))` (never bare `existsSync(childDir)`), enumerate all present initialized gitlink children before sync (clean guard + detach) and re-enumerate `git ls-tree -r -z HEAD` AFTER sync to fail loudly on any `saved-by-gclient-*` branch.
  - `packages/codkit/src/lib/gitHistory.ts` — add `{ path, mode: '160000', oid }` variant to `HistoryChange` emitting `M 160000 <oid> "<path>"`.
- **Verification:** `npm run typecheck`, `npx vitest run packages/type-api packages/type-chromium`.

### Packet P2.2 — `.ckpatch` Optional `# repo:` Header + `subrepoMap.ts` + `subrepoPin.ts`
- **Files:**
  - `packages/codkit/src/lib/subrepoMap.ts` (new)
  - `packages/codkit/src/lib/subrepoPin.ts` (new)
  - `packages/codkit/src/lib/patchFormat.ts` — add optional `repo` (`HEADER_FIELDS` after `layer`, `repo: string` defaulting to `'//'`, `repoExplicit: boolean`), cross-check `targetPath.startsWith('<rel>/')`, lossless serialize/parse, forward `repo` in `formatPatchHeader`, preserve v2 schema.
  - `packages/codkit/src/lib/pendingHeader.ts` — allow optional `repo?: string` in pending header JSON (written only when child repo).
  - `packages/codkit/src/lib/rebaseOntoPinPending.ts` — include `repo`/`repoExplicit` in `rebaseHeaderMetadataSha256` only when `repoExplicit === true` (zero change to single-repo hashes).
  - `packages/codkit/test/unit/subrepoCore.test.ts` (new) — tests for `subrepoMap`, `subrepoPin` (single + 2-level nested gitlink chain + DEPS `Var()` fallback + linked `.git` file + missing pin), `patchFormat` `# repo:` round-trip + invalid `# repo:` refusals, `gitHistory` `160000` gitlink commit.
- **Verification:** `npx vitest run packages/codkit/test/unit/subrepoCore.test.ts packages/codkit/test/unit/patchFormat.test.ts packages/codkit/test/unit/artifactCodec.test.ts`.

### Packet P2.3 — Multi-Repo `syncEngine` / `load` / `TreeMark` / `driftGuard` (`subrepoSync.ts`)
- **Files:**
  - `packages/codkit/src/lib/subrepoSync.ts` (new)
  - `packages/codkit/src/lib/treeCache.ts` — add optional `subrepos?: Record<string, { pinSha: string; branchTip: string }>` on `TreeMark` + `treeMarkSchema`; in `fastPathConditions`, require valid `mark.subrepos` + verified child branch tip & `HEAD` when `subrepoChecks` are supplied (failing fast-path if `mark === null` or any child mismatches).
  - `packages/codkit/src/lib/syncEngine.ts` — delegate child-repo branch build, deepest-first checkout (BEFORE `src`'s `moveWorkTree`), child mark writes, `src`'s `codkit: update subrepo gitlinks` commit, multi-repo `dryRunPlan`, fast-path `restoreDeltaBytesOf`, and `restoreToTip` to `subrepoSync.ts`; expose `subrepoTips` on `SyncResult` & `buildAppliedTip`/`buildGeneratedTip`; single-repo short-circuit keeps generated branch SHAs byte-identical.
  - `packages/codkit/src/lib/driftGuard.ts` — accept optional `patchedRepos`/`protectNestedGitRepos`; pass `--ignore-submodules=all` on `src` in multi-repo mode; inspect every child repo for dirty files (prefixed `<rel>/`), `foreignCommits`, and `saved-by-gclient-*` branches. Wire all 6 callers (`syncEngine.ts:460,627,767`, `ciEngine.ts:352`, `packageEngine.ts:519`, `workspaceFinish.ts:93`).
- **Verification:** real-Git multi-repo `load` + `load --dry-run` + nested 2-level gitlink test proving `git -C src status` and child statuses are 0 lines with `diff.ignoreSubmodules=dirty`, plus single-repo SHA byte-identity regression test.

### Packet P2.4 — Multi-Repo `marker new`, `save`, `syncMerge`, `verify`, `explain`, `ci --effective-diff`
- **Files:**
  - `packages/codkit/src/lib/subrepoSave.ts` (new)
  - `packages/codkit/src/commands/markerNew.ts` — route target into enclosing child repo (declared or O(1) discovered), check child `bytesAtPin` (including `--new-file`), store optional `repo` in pending header.
  - `packages/codkit/src/lib/saveEngine.ts` & `packages/codkit/src/lib/syncMerge.ts` — delegate multi-repo `changesSince` (skipping `160000` gitlinks on `src` to prevent `EISDIR`), child `foreignCommits`, O(1) dormant-child promotion into `codkit.json` (`loadBaseConfig` + `serializeBaseConfig` + reloading `config`/`type` before `runSync` + staging `codkit.json` in `stageDeltaPaths` on `--commit`), child `bytesAtPin` + `# repo:` preservation (`:1018`, `:1046`), and child post-save tree match to `subrepoSave.ts`. Thread multi-repo `changesSince` + child `bytesAtPin` into `syncMerge.ts:classifyTargets`.
  - `packages/codkit/src/lib/verifyEngine.ts` — verify `# repo:` matches `layout.patchedRepos`; route `bytesAtPin`, `upstreamExists`, `checkOnePatchMarkers`, `runStagedFast`/`checkStagedPatch`, `checkRules`, `checkOverlays`, `verifyOwn` through child repos; update `checkCompleteness` to exempt updated child gitlinks in `src`, merge child `(childPinSha, childTip)` diffs into `changed`, and route `resourceBlobPairs` + `listedFilesAtRef` per repo.
  - `packages/codkit/src/lib/explainEngine.ts` & `packages/codkit/src/commands/explain.ts` — report `repo` & `repoPinSha`, run offline `git blame` inside `childDir` over `${childPinSha}..HEAD -- ${innerPath}`.
  - `packages/codkit/src/lib/ciEngine.ts` — run full dormant sub-repo sweep barrier before CI steps; extend `effectiveDiffStep` to resolve `baseConfig` & `config` `patchedRepos` independently, exclude patched child gitlinks from `src`'s diff (`:(exclude,literal)<rel>`), and concatenate child diffs (`--src-prefix=a/<rel>/ --dst-prefix=b/<rel>/`) across the union of touched child repos.
- **Verification:** unit + e2e tests covering `marker new`, `save`, O(1) promotion + `--commit`, `syncMerge`, `verify` (`checkCompleteness` + `runStagedFast`), `explain`, `ci --effective-diff`.

### Packet P2.5 — Progressive Sub-Repo Indexer (`subrepoIndex.ts`), `status --deep`, `forecast`/`cycle` (`subrepoClassify.ts`), `workspaceRemove`/`workspaceFinish`
- **Files:**
  - `packages/codkit/src/lib/subrepoIndex.ts` (new)
  - `packages/codkit/src/lib/argv.ts` & `packages/codkit/src/commands/status.ts` — add `--deep` flag on `status`, pass `subrepoChecks` into `fastPathConditions`, pass `--ignore-submodules=all` on `src` in multi-repo mode, aggregate patched-repo status + progressive dormant sweep + honest partial/full coverage output & JSON payload.
  - `packages/codkit/src/lib/subrepoClassify.ts` (new)
  - `packages/codkit/src/lib/cycleClassify.ts`, `packages/codkit/src/lib/upgradeAnalysis.ts`, `packages/codkit/src/lib/cycleMaterialize.ts`, `packages/codkit/src/lib/cycleResolve.ts` — route child-repo patches through `subrepoClassify.ts`: `(oldChildPin, newChildPin)` resolution, `oldChildPin === newChildPin` fast clean, child 3-way merge & rename detection, shallow-child `cause: null` support (`CycleClassificationCause` + `upgradeAnalysis.ts:103-105` + `cycleResolve.ts` `cause: "none"`), child blob/index materialization in `cycleMaterialize.ts`, child status/prove in `cycleResolve.ts`, and child rename recovery check in `cycleClassify.ts:550`.
  - `packages/codkit/src/lib/workspaceRemove.ts`, `packages/codkit/src/lib/workspaceFinish.ts`, `packages/codkit/src/commands/workspace.ts` — allowlist `.codkit/cache/subrepo-index.json` in finish & remove; resolve `allowGitlinks` in `commands/workspace.ts` (including crash-recovery fallback via `record.type.id` + `codkit.json` at `record.finished.patchsetCommit` when `patchset.path` is already removed); track `gitlinkDirs` separately in `workspaceRemove.ts:check` + verify clean/HEAD/no-`saved-by-gclient` in `walk()`.
  - `packages/codkit/test/e2e/subrepoMultiRepo.test.ts` (new) — full end-to-end real-Git multi-repo suite matching CONTRACT §4.3.
- **Verification:** `npx vitest run packages/codkit/test/unit/subrepo*.test.ts packages/codkit/test/e2e/subrepoMultiRepo.test.ts packages/codkit/test/unit/workspace*.test.ts`.

### Packet P2.6 — Baseline Specs Fold, Public Formats, Runtime, Docs, Full Floor & Gate 2
- **Files:**
  - `vibevm/vibespecs/modules/codkit/public-formats.json` — register `subrepo-index` (v1) pointing to an explicit anchor in `vibevm/vibespecs/modules/codkit/PROP-006-state-and-inventory.xml`.
  - `vibevm/vibespecs/modules/codkit/PROP-004-markers-and-patch-format.xml` (`# repo:` header)
  - `vibevm/vibespecs/modules/codkit/PROP-006-state-and-inventory.xml` (`SUBREPO-INDEX` cache + `TreeMark.subrepos`)
  - `vibevm/vibespecs/modules/codkit/PROP-007-cli.xml` (`status --deep`, multi-repo `explain`/`save`)
  - `vibevm/vibespecs/modules/codkit/PROP-008-engines.xml` (multi-repo `load`/`sync`/`driftGuard`/`verify`/`cycle`, progressive indexer)
  - `vibevm/vibespecs/modules/chromium/PROP-001-chromium-type.xml` (`patchedRepos`, full child `gclient-sync` handshake)
  - Regenerate `runtime:build`, `docs`, `specmap.json`, `kit`, `release:npm -- --smoke-test`.
- **Verification:** Complete regression floor + live read-only checks on VCode, `runpm-patch`, and `/data/chromium/src` -> present **Owner Gate 2** preview and STOP for approval.

## Risk & Mitigation Notes

1. **Single-repo SHA stability:** Guarded by `isMultiRepo` short-circuit (`patchedRepos` absent or `['//']` and zero `# repo:` patches). Explicit regression test asserts identical generated-branch commit SHAs before/after Phase 2.
2. **Nested gitlinks (up to 3 levels in Chromium):** `subrepoPin` resolves pins recursively along the immediate enclosing parent repo chain, and `subrepoSync` builds & checks out deepest-first so intermediate parent gitlink updates cascade cleanly up to `src` before `src`'s worktree moves.
3. **Overlay / resource / rule / removed in child repos:** `subrepoSync` partitions ALL artifact kinds by `routeTargetPath`, `verifyEngine` validates `# repo:` on patches + routes `bytesAtPin`/`checkCompleteness` for all artifact kinds by `routeTargetPath`, and `saveEngine` handles `.ckpatch` extraction + `# repo:`.
4. **Windows / macOS / Linux paths:** All repo prefixes (`//v8`), `.ckpatch` paths (`v8/foo.cc`), and cache keys stay normalized POSIX; filesystem calls join segments via `join(treeDir, ...rel.split('/'))`.
5. **No daemon, no hidden partial clean, cold-start budget safe:** `subrepoIndex.ts` runs strictly synchronously/bounded inside CLI calls, keeps cold start within budget via pure-FS Tier 1 + bounded Tier 2, keys records by `treeId`, and prints explicit partial coverage whenever `scanned < dormantTotal`.
