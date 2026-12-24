# CONTRACT — `chromium-type-phase2` (Multi-Repo DEPS Patching + Progressive Sub-Repo Indexing)

## 1. Goal & Scope

Deliver **Phase 2** of Chromium-family fork support in `/fast/git/sbt/codkit` under Process Neon:

1. **Multi-repository nested DEPS patching (`patchedRepos`):**
   - Allow a patch set (starting with `@codkit/type-chromium` over upstream Chromium, without assuming Brave) to patch files inside both the root `src/` repository (`//`) and nested DEPS child Git repositories (e.g. `//v8`, `//third_party/skia`, `//third_party/devtools-frontend/src`, including nested gitlink chains up to 3 levels deep).
   - Keep **every existing single-repo project type** (`vscode`, `theia`, `generic`, `vscode-extension`, `npm-package`) on its exact existing single-repo fast path with **byte-identical generated branch SHAs** and zero behavioral drift.
   - Maintain a clean, real-Git workflow: after `codkit load`, BOTH `git -C src status` and `git -C src/<child> status` are 100% clean (zero `(new commits)` noise), while `gclient`'s `diff.ignoreSubmodules=dirty` setting is left untouched.
2. **Controlled progressive indexing for dormant DEPS children (`.codkit/cache/subrepo-index.json`):**
   - Never stall interactive `codkit status` by scanning 150–273 untouched DEPS children on every invocation (including cold start when the cache is absent or deleted).
   - Never hide uncaptured edits in dormant children silently: run an instant pure-FS `stat(HEAD, index)` + `HEAD !== gitlinkSha` probe across all present dormant children + a time-budgeted progressive worktree sweep (`<= 200 ms`, no daemon), report partial coverage honestly (`dormant repos scanned K/N ... run codkit status --deep`), and provide a full parallel barrier on `codkit status --deep`, `codkit ci`, and pre-`gclient sync`.
3. **Full gclient child handshake & workspace removal safety:**
   - Guard -> detach every touched initialized child -> `gclient sync` -> re-enumerate all present gitlink children -> fail loudly on any `saved-by-gclient-*` branch in `src` or any present child repo -> `codkit load`.
   - Allow `codkit workspace remove` on multi-repo checkouts containing `160000` gitlinks only after verifying every present initialized child repo is clean with zero foreign commits, zero `saved-by-gclient-*` branches, and `HEAD === recordedGitlinkSha` (including crash-recovery retries after `patchset-removed`), and allowlist `.codkit/cache/subrepo-index.json` in workspace finish/remove checks.

## 2. Out of Scope

- Fork-over-fork (`@codkit/type-brave`, `codkit/upstream-base/<brave-pin>`, Brave patches/Plaster/Shields) — reserved for **Phase 3**.
- Modifying external repositories (`/fast/git/sbt/vcode`, `/fast/git/sbt/clean/*`, `/fast/git/sbt/runpm*`, `/data/chromium/src` permanent state).
- Running any background daemon for sub-repo indexing (explicitly forbidden: all progressive sweeps run bounded inside CLI invocations).

## 3. Normative Contracts

### C1. `@codkit/type-api` & `@codkit/type-chromium` Multi-Repo Declaration
- `LayoutArea` gains optional `readonly patchedRepos?: readonly string[]` (normalized GN-style prefixes: `'//'` and `'//<safe-rel-path>'`, no trailing `/`, no `.`/`..`, deduplicated, sorted).
- Absent or `['//']` means single-repo mode (all 5 existing types omit it).
- `@codkit/type-chromium`'s `configSchema` gains optional `patchedRepos: z.array(gnRepoPrefix).optional()`, exposed through `layout.patchedRepos` (always including `'//'` when child repos are present).
- `packages/type-chromium/src/build.ts` strips the leading `'//'` from each child entry in `patchedRepos` before passing `--detach-repo <rel>` to `gclient-sync.mjs` (never passing `'//v8'` where `path.resolve` would jump to filesystem root `/v8`).

### C2. `.ckpatch` Optional `# repo:` Header (Schema 2, Lossless)
- `packages/codkit/src/lib/patchFormat.ts` adds optional `# repo:` immediately after optional `# layer:` in `HEADER_FIELDS`:
  - Omitted when target belongs to root repo `'//'` (`header.repo === '//'`, `header.repoExplicit === false`).
  - Present when target belongs to a child repo (`# repo: //v8`, `header.repo === '//v8'`, `header.repoExplicit === true`).
  - Value must match `^\/\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$` (rejecting `'//'`, `'..'`, trailing `'/'`, backslashes).
  - Cross-field invariant: when `header.repoExplicit === true` (`//<rel>`), `targetPath` MUST start with `<rel>/`; otherwise `parseCkpatch` throws `CK-E-ARTIFACT-BROKEN`.
  - Filename and `--- a/...` / `+++ b/...` paths remain **always `src`-relative** (e.g. `v8/foo.cc` -> `delta/patches/v8__foo.cc.ckpatch`), preventing cross-repo filename collisions and preserving one unified `src`-relative namespace across `status`, `save`, `verify`, `explain`, `owners.json`, and `touchedUpstreamFiles`.
  - Round-trip invariant: `serializeCkpatch(parseCkpatch(bytes))` is byte-for-byte identical for both root patches (no `# repo:`) and child-repo patches (`# repo: //<rel>`).
  - `formatPatchHeader` forwards `repo` when present, and `rebaseHeaderMetadataSha256` includes `repo` only when `repoExplicit === true` so all existing single-repo hashes stay byte-identical.
  - Schema stays `# codkit-patch: 2`.

### C3. Child Repo Pin Resolution (Including Nested Chains) & Gitlink History Writing (`subrepoPin.ts`, `gitHistory.ts`)
- Given `(treeDir, srcCommitSha, repoRelPath)`:
  - Resolves along the immediate enclosing parent repo chain (supporting nested gitlinks up to 3 levels deep, e.g. `src -> third_party/foo -> bar`, because a Git tree in `src` holds `160000 third_party/foo` as a commit leaf while `third_party/foo` holds `160000 bar`):
    1. Walk parent prefixes from shortest to longest; for each step `(parentDir, parentCommitSha, relWithinParent)`:
       - Primary: read `160000` gitlink entry via `git -C <parentDir> ls-tree <parentCommitSha> -- <relWithinParent>`.
       - Fallback (for direct `src` children when `DEPS` pins without a gitlink): parse `DEPS` at `<srcCommitSha>` (`git show <srcCommitSha>:DEPS`), resolving `vars = { ... }` + `Var('...')` strings for `'src/<repoRelPath>'` (or `'<repoRelPath>'`).
    2. Missing/unresolvable pin -> `CK-E-PIN-UNREACHABLE` naming the repo and enclosing commit.
- `gitHistory.ts`: `HistoryChange` supports `{ readonly path: string; readonly mode: '160000'; readonly oid: string }`, emitting `M 160000 <oid> "<path>"` in `fast-import`.
- Generated commits in `src` and every child repo NEVER emit a `Change-Id:` footer (`LASTCHANGE` invariant).

### C4. Multi-Repo `load` / `syncEngine` + TreeMark (`subrepoSync.ts`, `treeCache.ts`)
- When child repos are present in the patch set (`patchedRepos` excluding `'//'`, plus any child repo referenced by artifacts):
  - Artifacts route to their owning repo by longest-prefix match (`subrepoMap.ts`).
  - Enclosing parent repos along any nested child chain (e.g. `third_party/foo` when `third_party/foo/bar` is patched) are included automatically even if they have no direct patches of their own.
  - Repos are built and (on non-dry-run `load`) checked out **deepest-first** BEFORE `src`'s `moveWorkTree(src, branch)`:
    - Verify `childDir` is an initialized Git repo (`existsSync(join(childDir, '.git'))`) containing `childPinSha^{commit}`.
    - Build `codkit/applied/<pinKey>` from `childPinSha` via `writeHistory` using `innerPath` (stripping `<rel>/`), appending `codkit: update subrepo gitlinks` for any modified immediate sub-child gitlinks, with deterministic author/date/trailers and NO `Change-Id:`.
    - On non-dry-run `load`: `updateRef`, `moveWorkTree`, `restoreDeltaBytes` for that child's delta targets, and write `childDir/.git/codkit/applied.json` mark **before** moving `src`'s worktree (so `src`'s `diffAgainstHead` never sees a mismatched child gitlink and never triggers `assertNothingMoved`).
  - In `src`:
    - Build `src`'s `codkit/applied/<pinKey>` from `localPinSha` with all root (`//`) artifacts.
    - If any immediate child repo has `childTipSha !== childPinSha` and `src` has a `160000` gitlink at `<rel>` in `pinEntries`, append one final deterministic commit:
      - Subject: `codkit: update subrepo gitlinks`
      - Changes: sorted `{ path: rel, mode: '160000', oid: childTipSha }`
      - Trailers: `Codkit-Patchset-Commit`, `Codkit-Upstream-Pin`, and one `Codkit-Subrepo: //<rel>@<childTipSha>` per updated child (NO `Change-Id:`).
    - Record optional `subrepos?: Record<string, { pinSha: string; branchTip: string }>` in `src`'s `TreeMark` (omitted in single-repo mode).
    - `fastPathConditions`: in multi-repo mode, `mark === null` or missing/mismatched `mark.subrepos` MUST fail fast-path (cannot skip verifying child repos); every recorded child repo's branch tip and `HEAD` are checked in both `load` and `status`.
  - `dryRunPlan`, fast-path `restoreDeltaBytesOf`, and `restoreToTip` route per-repo so `codkit load --dry-run` and fast-path restores work identically for child targets.
  - `SyncResult`, `buildAppliedTip`, and `buildGeneratedTip` expose per-child `subrepoTips: Readonly<Record<string, string>>`.
- Invariant: immediately after `codkit load`, `git -C src status --porcelain` is empty AND `git -C src/<child> status --porcelain` is empty.

### C5. Multi-Repo `driftGuard`, `marker new`, `save`, `syncMerge`, `verify`, `explain`, `ci --effective-diff`, `forecast`/`cycle`
- **Gitlink `EISDIR` prevention:** In multi-repo mode (`protectNestedGitRepos` or child repos present), `src` calls to `changesSince`, `driftGuard`, and `status` pass `--ignore-submodules=all` (or skip `160000` gitlink entries) so `src` never emits bare `"v8"` dirt or throws `EISDIR` on `readFileSync`, while child repos are inspected explicitly.
- **`driftGuard.ts`:** All 6 callers (`syncEngine.ts`, `ciEngine.ts`, `packageEngine.ts`, `workspaceFinish.ts`) pass multi-repo context; `driftDirty` checks `src` plus every declared/patched child repo for dirty worktree files (prefixed `<rel>/`), `foreignCommits`, and `saved-by-gclient-*` branches.
- **`marker new <path>`:** Routes `<path>` to its enclosing child repo (declared or O(1) discovered when `protectNestedGitRepos === true`), checks child `bytesAtPin(childDir, childPinSha, innerPath)` (including `--new-file` validation), inserts markers in `childDir/innerPath`, and stores optional `repo: '//<rel>'` in `.codkit/pending/<encoded>.json`.
- **`saveEngine.ts` & `syncMerge.ts`:**
  - Collects dirty upstream files and child `foreignCommits` across `src` + every `patchedRepo`.
  - `syncMerge.ts` (`classifyTargets`) uses multi-repo `changesSince` and child `bytesAtPin` so scoped saves in child repos never trigger false `CK-E-PATCHSET-MOVED`.
  - For explicit positional paths (`codkit save third_party/skia/src/foo.cc`), performs O(1) upward `.git` lookup (`discoverEnclosingChildRepo`) when `protectNestedGitRepos === true`; if the target lives in a dormant child repo `//<rel>` not yet in `patchedRepos`, promotes `'//<rel>'` canonically into `codkit.json#typeConfig.patchedRepos` via `loadBaseConfig` + `serializeBaseConfig`, reloads/reconfigures `config` and `type` before calling `runSync`, and stages `codkit.json` in `stageDeltaPaths` when `--commit` is set.
  - Reads `pinBytes` from `childDir` at `childPinSha:innerPath`, writes `# repo: //<rel>` in the `.ckpatch` header (preserving `# repo:` across rebase/override rewrites), rebuilds affected branches, and verifies working-tree match across `src` + every patched child repo.
- **`verifyEngine.ts`:**
  - Verifies every `.ckpatch` with `# repo: //<rel>` has `//<rel>` declared in `layout.patchedRepos` and `targetPath` prefixed by `<rel>/`.
  - Routes `bytesAtPin`, `upstreamExists`, `checkOnePatchMarkers`, `runStagedFast`/`checkStagedPatch`, `checkRules`, `checkOverlays`, and `verifyOwn` through the owning child repo.
  - Updates `checkCompleteness`: exempts updated `160000` gitlink paths of patched child repos in `src`, diffs each patched child repo `(childPinSha, childTip)` and merges `<rel>/${innerPath}` into `changed`, and routes child `resourceBlobPairs` and `listedFilesAtRef` through their owning child repo.
- **`explainEngine.ts`:**
  - Resolves owning repo (`repo: '//'` or `'//<rel>'`) and `repoPinSha`, includes them in text and `--json` output, and runs bounded offline `git blame --porcelain ${childPinSha}..HEAD -- ${innerPath}` inside `childDir`.
- **`ciEngine.ts` (`--effective-diff` & barrier):**
  - Runs the full dormant sub-repo sweep barrier before CI steps (failing if any dormant child has unextracted edits).
  - In `effectiveDiffStep`: resolves `baseConfig` and current `config` `patchedRepos` independently, builds in-object tips per touched repo (`subrepoTips`), filters patched child gitlink paths out of `src`'s diff via `:(exclude,literal)<rel>`, and concatenates `git diff --src-prefix=a/<rel>/ --dst-prefix=b/<rel>/` for each child repo in the union (falling back to the respective child pin SHA when a child repo was added or removed in the PR).
- **`upgradeAnalysis.ts`, `cycleClassify.ts`, `cycleMaterialize.ts`, `cycleResolve.ts` (`forecast` & `cycle`):**
  - For artifacts belonging to child repo `//<rel>`, resolves `(oldChildPin, newChildPin)` from `src` at `(oldPin, newRef)`.
  - If `oldChildPin === newChildPin`: immediately classifies as `clean` (zero child Git work).
  - If `oldChildPin !== newChildPin`: runs rename detection and 3-way merge classification inside `childDir` over `(oldChildPin, newChildPin)` using `innerPath`, mapping results back to `src`-relative paths; throws `CK-E-PIN-UNREACHABLE` if `newChildPin` is missing.
  - **Shallow child `cause` contract:** When a child repo is shallow and lacks intermediate commit history between `oldChildPin` and `newChildPin`, `cause` degrades honestly to `null` (never fabricating a fake commit SHA); `CycleClassificationCause` and `upgradeAnalysis.ts` explicitly permit `cause === null` for shallow child repos (`shallowSubrepo: true`), and `cycleResolve.ts` accepts `cause: "none"` for such blockers.
  - `cycleMaterialize.ts`, `cycleResolve.ts`, and `cycleClassify.ts` (`assertRecoveryEvidence`) route child-repo blob lookups, conflict staging/materialization, dirty worktree inspection, and rename verification through `childDir` + `innerPath`.

### C6. Progressive Sub-Repo Indexer (`.codkit/cache/subrepo-index.json`, `codkit status --deep`)
- New module `packages/codkit/src/lib/subrepoIndex.ts` with versioned schema `codkitSubrepoIndex: 1` (keyed per `treeId` inside `.codkit/cache/subrepo-index.json` so multiple fork trees sharing one patchset never thrash each other), registered in `vibevm/vibespecs/modules/codkit/public-formats.json`.
- Cache file is disposable, gitignored under `.codkit/`, and deleting it cleanly triggers rebuild.
- Only active when `type.layout.protectNestedGitRepos === true`.
- Discovery: lists all `160000` gitlinks in `src` via `git ls-tree -r -z HEAD` (fast ~50ms on Chromium's 273 gitlinks) minus `patchedRepos`, keeping only those present on disk with `.git` (supporting both `.git` directories and linked `.git` pointer files `gitdir: ...` resolved in pure Node FS without spawning `git`).
- **Tier 1 (instant pure-FS probe, ~3–5 ms):** resolves `<child>/.git` -> reads `HEAD` (following `ref: ...` to its ref file or `packed-refs`) and stats `index` `(mtimeMs, size)`.
  - On cache hit where `HEAD` or `index` changed: immediately scans that child with `git status --porcelain`.
  - On cold start (uncached child): checks `childHeadSha !== gitlinkSha` cheaply in pure FS (flagging moved HEAD immediately) and queues worktree scanning into Tier 2 without blowing the 200 ms budget.
- **Tier 2 (bounded progressive sweep):** in ordinary `codkit status`, sweeps uncached/stale dormant children round-robin from the persisted per-tree cursor (prioritizing recently modified directories) within a strict `200 ms` budget (configurable for tests). Zero background daemon.
- **Honest reporting invariant:**
  - If `dormantTotal > 0` and not all dormant children were covered in this run, `codkit status` prints an explicit partial-coverage line (`dormant repos scanned K/N (D dirty; last full sweep <age|never> — run codkit status --deep)`) and reports structured `subrepoIndex` data in `--json`.
  - Any dirty dormant child path is surfaced in `upstream files` (with `src`-relative path) and causes exit code `1`.
  - `codkit status --deep` sweeps 100% of present dormant children, updates `lastFullSweepAt`, and prints `dormant repos scanned N/N (full sweep; D dirty)`.

### C7. `gclient-sync.mjs` Full Child Handshake & `workspaceRemove.ts` / `workspaceFinish.ts`
- `packages/type-chromium/bin/gclient-sync.mjs`:
  - Checks `existsSync(join(childDir, '.git'))` (never bare `existsSync(childDir)`, which would walk into parent `src` on empty uninitialized gitlink mountpoints).
  - Enumerates all present initialized gitlink children via `git ls-tree -r -z HEAD` before sync (refusing dirty state) and detaches every touched child branch before `gclient sync`.
  - Re-enumerates `git ls-tree -r -z HEAD` AFTER `gclient sync` so newly fetched children are also checked for `saved-by-gclient-*` branches, failing loudly on any hit.
- `packages/codkit/src/lib/workspaceRemove.ts` & `workspaceFinish.ts` & `commands/workspace.ts`:
  - Allowlist `.codkit/cache/subrepo-index.json` (when present) alongside `treeCachePath` in both `workspaceFinish.ts` and `workspaceRemove.ts`.
  - Pass multi-repo `patchedRepos` into `workspaceFinish.ts`'s `driftDirty` check.
  - Thread `allowGitlinks` into `removeWorkspace`: resolve from `resolveWorkspaceType(record)` when `record.patchset.path` exists; during crash-recovery retries (`record.state === 'removing'` after `patchset-removed`), resolve `protectNestedGitRepos` from `record.type.id` + `codkit.json` read from `record.patchset.commonDirectory` at `record.finished.patchsetCommit` (preserved by `preserveHead`).
  - In `workspaceRemove.ts:check`: when `allowGitlinks && role === 'fork'`, track `160000` index entries in a dedicated `gitlinkDirs: Map<string, string>` (`path -> recordedSha`, adding only strict parent directories to `directories`). In `walk()`, when `entry.isDirectory() && !entry.isSymbolicLink() && gitlinkDirs.has(path)`:
    - allow empty uninitialized mountpoints (no entries inside);
    - if `.git` is present, verify clean `git status --porcelain`, zero `saved-by-gclient-*` branches, and `HEAD === recordedSha` (without recursing into `src`'s `paths`);
    - refuse dirty/moved/non-empty-non-repo gitlink dirs with `CK-E-DIRTY-TREE`.
  - Non-multi-repo types keep the exact existing `CK-E-CONFIG` refusal on `160000` entries.

### C8. Spec Preservation & Documentation
- Fold Phase 2 contracts directly into baseline specs (`PROP-004-markers-and-patch-format.xml`, `PROP-006-state-and-inventory.xml`, `PROP-007-cli.xml`, `PROP-008-engines.xml`, `PROP-016-project-types.xml`, `modules/chromium/PROP-001-chromium-type.xml`, `public-formats.json`), update `specmap.json`, regenerate `docs/codkit/reference/*.md`, and refresh `type-registry.json`.
- Keep every newly created `.ts`/`.mjs` file strictly `<= 600` lines (zero new `conform` findings).

## 4. Verification Floor

1. All static & structural gates: `format:check`, `formats:check`, `types:check`, `typecheck`, `runtime:check`, `trace:check`, `docs:check`, `specmap --check`, `supply:check`, `mirror:test`, `npm run kit`, `npm run release:npm -- --smoke-test`.
2. Full Vitest suite (`npm test` across all packages, 0 regressions).
3. Dedicated Phase 2 real-Git multi-repo integration tests (`packages/codkit/test/unit/subrepo*.test.ts` + `packages/codkit/test/e2e/subrepoMultiRepo.test.ts`):
   - Real-Git `src/` + nested gitlink `v8/` (and 2-level nested gitlink `third_party/outer/inner/`) + dormant ignored gitlink `third_party/dormant/` + tracked-but-ignored file:
     - `load` & `load --dry-run` -> `git -C src status` AND `git -C src/v8 status` both 0 lines (even with `diff.ignoreSubmodules=dirty` set!);
     - edit `src/v8/foo.cc` -> `codkit status` reports `v8/foo.cc` (no bare `v8` or `EISDIR`) even with `diff.ignoreSubmodules=dirty`;
     - `codkit marker new v8/foo.cc` + `codkit save v8/foo.cc` -> creates `delta/patches/v8__foo.cc.ckpatch` with `# repo: //v8` -> clean again; subsequent `codkit save` does not trigger `CK-E-PATCHSET-MOVED`;
     - edit dormant child `third_party/dormant/bar.cc` -> O(1) `codkit save third_party/dormant/bar.cc --commit` promotes `//third_party/dormant` into `codkit.json#typeConfig.patchedRepos`, stages `codkit.json` + patch, rebuilds cleanly;
     - progressive indexer: cold start stays within budget with honest partial coverage (`dormant repos scanned K/N ... run codkit status --deep`); handles linked `.git` file (`gitdir: ...`); deleting `.codkit/cache/subrepo-index.json` cleanly rebuilds; `codkit status --deep` catches dirty dormant child and reports `N/N (full sweep)`;
     - `codkit verify` (including `checkCompleteness` + `runStagedFast`), `codkit explain v8/foo.cc` (with offline blame in `v8/`), `codkit ci --effective-diff` (cross-repo unified diff, including child repo added in PR);
     - sub-repo pin bump through `codkit forecast` AND `codkit cycle` (moved child pin, unchanged child pin fast-path, and shallow child `cause: null` degradation);
     - simulated `saved-by-gclient-deadbeef` branch triggers loud refusal in `driftGuard` and `gclient-sync.mjs`; empty uninitialized gitlink mountpoint does not cause `gclient-sync.mjs` to touch parent `src`;
     - `workspaceFinish` + `workspaceRemove` (including crash-recovery retry after `patchset-removed`) allow clean gitlinks + `.codkit/cache/subrepo-index.json` when `allowGitlinks: true`, and refuse dirty child repo;
     - single-repo generated-branch SHA byte-identity lock proves zero drift for existing 5 types.
4. Live read-only checks on VCode (`/fast/git/sbt/vcode`), `runpm-patch`, and `/data/chromium/src` (offline `status --deep` / `check-tree` / smoke with clean restore).
