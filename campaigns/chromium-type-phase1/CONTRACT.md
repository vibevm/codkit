# Contract: Chromium-Family Support & Core Engine Hardening (Phase 1)

**Campaign:** `chromium-type-phase1`
**Status:** FROZEN (Owner Gate 1 approved 2026-12-24)
**Repository:** `/fast/git/sbt/codkit` (baseline `main` @ `7503ecd`, version `1.3.0`)
**Upstream Seed (read-only during implementation, tested in P7):** `/data/chromium/src` (hybrid `--depth=1` + `--unshallow --filter=tree:0` + `commit-graph`, tags `159.0.8154.112`, `159.0.8154.113`, `160.0.8195.60`, root anchor `a5068f5fa11005232bc4383c54f6af230f9392fb`).

---

## 1. Frozen Requirements

### 1.1 Engine Hardening (`packages/type-api`, `packages/codkit` — strictly type-agnostic)
1. **Subject-agnostic cycle read identity (writes 100% byte-identical):**
   - `recognizeBump` (`cycleControlGit.ts`) matches a bump commit on read by: (a) single parent (`parents.length === 1`), (b) strict terminal `Codkit-Cycle: <pinKey(targetPin)>` trailer (consistent with `assertCanonicalHistoryTrailers` in `cycleCommit.ts:461-481`, fast-failing immediately after `cat-file commit`), (c) `diff-tree` touching only `codkit.json`, and (d) canonical `before.pin -> targetPin` config transition.
   - `cycleEngineTransition.ts` and `cycleEngineTerminal.ts` validate transition/terminal receipts against structured `targetPin` fields rather than `record.subject.includes(pinKey(...))`.
   - All written commit subjects and trailers remain 100% byte-identical so existing SHAs and CI cache keys do not move.
2. **Bijective `__` patch-name encoding (`patchFormat.ts`, `containedFile.ts`):**
   - Per path segment (between `/`): `~ -> ~t`, `__ -> ~u`, and for every non-final segment ending with `_`, trailing `_ -> ~s` *(Gate F erratum: changed from `~_` to `~s` so an escaped trailing underscore cannot merge with the `__` join delimiter into `~___`)*. Join segments with `__`.
   - Decode: split on `__`, refuse empty segments (`a____b`, leading/trailing `__`) with `CK-E-ARTIFACT-BROKEN`, single-pass unescape `~t`/`~u`/`~s` (refusing `~s` outside the end of a non-final segment for strict bijectivity), refuse any other `~<x>` or trailing lone `~`.
   - 100% byte-identical for all existing paths without `~`, `__`, or trailing-`_` directory segments.
   - `containedFile.ts` permits escaped `.ckpatch` basenames (with `~` and leading `.`/`_`/`~`) while keeping `safeBasenameProblem` unchanged for tags, channels, inputs, and bundles.
3. **Extensionless markers & Chromium-family comment forms (`markers.ts`, `conventions.json`, `conventionsFile.ts`, `publishScrub.ts`):**
   - `markerKeyOf(path)` returns the exact basename when a file has no `.` (`DEPS`, `OWNERS`, `METADATA`, `BUILD`).
   - `markerFormFor` uses `Object.hasOwn(conventions.markerComment, key)`, guards `_`-prefixed doc keys before lookup, and never falls back from a bare extensionless filename (e.g. `dir/c`) to a dotted extension (`.c`) while keeping dotted extension lookup case-insensitive.
   - Shipped `config/conventions.json` adds: `// codkit:` for `.c`, `.cc`, `.cpp`, `.cxx`, `.h`, `.hh`, `.hpp`, `.m`, `.mm`, `.rs`, `.mojom`, `.idl`, `.webidl`; `# codkit:` for `.gn`, `.gni`, `.py`, `.star`, `.bzl`, `DEPS`, `OWNERS`, `METADATA`, `BUILD`; `<!-- codkit: ... -->` for `.xml`, `.grd`, `.grdp`, `.xhtml`.
   - `conventionsExtensionSchema` accepts both `.ext` and extensionless basenames (`[A-Za-z0-9][A-Za-z0-9_-]*`, no interior `.`) and normalizes dotted keys to lowercase before duplicate checking against shipped keys.
4. **Subsystem ID cap `[0-9]{3}` -> `[0-9]{3,4}`:**
   - Widened consistently in `conventionsFile.ts:70` (`idPatternOf`), `markers.ts:278` (`markerPattern`), and `genLicensing.ts:252` (`idAllocator`, `<= 9999`), plus regenerated `docs/codkit/reference/conventions.md`.
5. **Pluggable guard-test extractor (`BuildArea.extractGuardTestIds?`):**
   - Optional hook on `BuildArea` taking `(paths: readonly string[], readFile: (relativePath: string) => string | null): readonly string[]` so binary files in `delta/own/` are never read.
   - Wired through `ownTestIds(patchesDir, type?)` at all three callers: `inventory.ts`, `verifyEngine.ts`, and `imagesetEngine.ts` (defaulting to existing TS/JS AST scan when `type?.build.extractGuardTestIds` is undefined).
6. **Touched upstream file budget (`LayoutArea.maxTouchedUpstreamFiles?`):**
   - Counts distinct upstream target paths across `delta/patches`, `delta/rules`, `delta/overlays`, `delta/resources`, and `delta/removed.json` (excluding `delta/own`).
   - When configured: `codkit status` prints `touched upstream files N/M` (and exposes `touchedUpstreamFiles` + `maxTouchedUpstreamFiles` in `--json`), and `codkit verify` fails with `CK-E-PATCH-BUDGET` (exit 1) when `N > M`.
   - When undefined (all 5 existing types): omitted and unchecked.
7. **Nested Git repo protection & safe `:(exclude)` pruning (`LayoutArea.protectNestedGitRepos?`, `syncEngine.ts:cleanUntracked`):**
   - When `protectNestedGitRepos === true`, `cleanUntracked` memoizes ancestor checks and skips any path whose self or ancestor contains a `.git` directory or `.git` file.
   - For literal root-anchored directory patterns in `cleanupWhitelist` verified via `lstatSync(...).isDirectory()` that are neither equal to nor an ancestor of any `ownedRoot` carrying `buildOutputs`, pass `['--', '.', ':(top,literal,exclude)<dir>', ...]` to `git ls-files --others --ignored --exclude-standard -z` while keeping `matchesCleanupWhitelist` in Node.js as the authoritative filter.
   - Fix inaccurate doc comment on `LayoutArea.cleanupWhitelist` in `packages/type-api/src/layout.ts`.
8. **Hybrid `tree:0` promisor repo support (no `allowShallowUpstream` weakening for `src`):**
   - Pin reachability (`treeIdentity.ts`, `upgradeAnalysis.ts`, `cycleControlGit.ts`) verifies `cat-file -e <sha>^{tree}` so an unmaterialized `tree:0` commit fails fast with `CK-E-PIN-UNREACHABLE` and a `--depth=1` fetch hint.
   - `cause.ts` (`findCause`, `findLifecycleCause`, cumulative diff) falls back to `{ sha: options.newPin, approx: true }` **strictly** when the repo has a promisor remote and git fails with a promisor missing-object / offline transport error (real object corruption still throws `CK-E-INTERNAL`).
9. **`LASTCHANGE` & ignored-but-tracked invariants:**
   - Dedicated regression tests assert that generated commits never emit `Change-Id:` and that `load`/`save` handle both an ignored gitlink (`mode 160000` matching `.gitignore`) and an ignored tracked regular file without data loss.
10. **`codkit explain <upstream-path>` (`explainEngine.ts`, `commands/explain.ts`, `LayersArea.explainPath?`):**
    - Offline engine command supporting `--json` and `--no-blame`.
    - Reports owning pin and all layers affecting `<upstream-path>` in application order (`.ckpatch`, `rewrite-rule`, `config-overlay`, `resource-file`, `removed`, `own`/`inputs`/`bundles`, plus optional `LayersArea.explainPath?` entries).
    - When the fork tree is loaded on `codkit/applied/<pin>` (and `--no-blame` is not given), runs `git blame --porcelain` over the generated branch and reports per-line-range last-modifying layer attribution.

### 1.2 New Project Type `@codkit/type-chromium` (`id: "chromium"`)
- `identity`: `tagPattern` `^\d+\.\d+\.\d+\.\d+$` (overridable via `typeConfig.identity.tagPattern`), fingerprints `chrome/VERSION`, `DEPS`, `.gn`, `BUILD.gn`.
- `layout`: `ownRoot` validation (forbidding reserved roots `out`, `buildtools`, `third_party/llvm-build`, `.git`), `protectNestedGitRepos: true`, `cleanupWhitelist` protecting `out/`, `third_party/`, `v8/`, `buildtools/`, `tools/clang/`, `tools/rust/`, `.gclient*`, `forbiddenPatchTargets`, `maxTouchedUpstreamFiles`, opt-in `shadowRoot` (`<ownRoot>/chromium_src`) with orphan/collision checks and `explainPath` reporting.
- `build`: pinned `depot_tools` (`.disable_auto_update` + `DEPOT_TOOLS_UPDATE=0`), deterministic `.gclient` synthesis + guard-detach-`gclient sync`-`runhooks`-`saved-by-gclient-*` check helper, declarative `typeConfig.gn` -> atomic write-if-changed `args.gn` helper + `gn gen` + `autoninja` (`SCCACHE_DIR`/`CIPD_CACHE_DIR`/`TMPDIR` under `/data`), `typeConfig.gn.cycleGates` compiled & executed via `ownTests`, `extractGuardTestIds` supporting gtest (`TEST`, `TEST_F`, `TEST_P`, `IN_PROC_BROWSER_TEST_F`, `// codkit:guard`) + Python (`def test_...`, `# codkit:guard`) + TS/JS, non-npm `dependencyProofForTree` (`v8/BUILD.gn`, `buildtools/<host>/gn`, `third_party/llvm-build/.../clang`, keyed by `DEPS` + `chrome/VERSION`), no `build-channels`.
- `advisory`: 4 `AdvisoryReader`s (`chrome/VERSION`, `DEPS` key toolchain/sub-repo revisions, `build/config/compiler/BUILD.gn`, `.gn` + `BUILD.gn`).
- `licensing`: `upstream-preserving` (`BSD-3-Clause` + `UPL-1.0`).
- Registered in `type-registry.json`, root `package.json`, `packages/codkit/package.json`, `supply-kit`, `@vibevm/codkit`, `.github/workflows/release.yml`, and docs/specs.

---

## 2. Explicit Exclusions (Deferred to Later Phases)
- Multi-repo nested DEPS patching (`patchedRepos`, `# repo: //v8`, per-child `codkit/applied/<pin>`, progressive sub-repo indexer `.codkit/cache/subrepo-index.json`) -> **Phase 2**.
- Fork-over-fork (`@codkit/type-brave`, per-file `codkit/upstream-base/<brave-pin>` via `fast-import`, Brave `patches/` + `rewrite/` + `chromium_src/` integration) -> **Phase 3**.
- No `git push` or npm/GitHub/GitVerse release publication without explicit owner instruction.

---

## 3. Acceptance Criteria
1. `npm run floor` passes 100% (`format:check`, `formats:check`, `types:check`, `typecheck`, `runtime:check`, `trace:check`, `docs:check`, `mirror:test`, `npm test`, `ai-native:structural`).
2. `npm run supply:check` and `npm run kit && npm run release:npm -- --smoke-test` pass with all 6 registered types (`problem: null`).
3. New regression tests cover: byte-identical single-repo generated-branch SHAs; byte-identical cycle commit writes + reworded-subject read; `__init__.py`/`a_/b`/`___`/`~` encoding round-trip; extensionless markers + `constructor` safety + no `dir/c` -> `.c` false match; 4-digit IDs (`CK-chrome-1000`); gtest/Python guard-ID extraction; `maxTouchedUpstreamFiles` status/verify enforcement; nested `.git` protection + `:(exclude)` pruning safety; `LASTCHANGE` no-`Change-Id:`; ignored gitlink + ignored tracked file; `codkit explain` (text, `--json`, blame); promisor `tree:0` pin tree check + `cause.ts` fallback.
4. Live read-only `codkit check-tree --offline` + `codkit verify --offline` pass on VCode (`/fast/git/sbt/vcode`) and `runpm` (`/fast/git/sbt/runpm-patch`).
5. Live offline smoke test on `/data/chromium/src` (disposable patchset in `/data/tmp/chromium-smoke-patchset/`): `load` -> clean `git -C /data/chromium/src status` -> 1-line edit in `chrome/` -> `save` -> `verify` -> `explain` -> measured dry-run `cycle` (`159.0.8154.113 -> 160.0.8195.60`) -> clean restore of `/data/chromium/src` to detached `160.0.8195.60`.
