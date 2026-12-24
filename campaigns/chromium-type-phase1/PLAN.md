# Implementation Plan: Chromium-Family Support & Core Engine Hardening (Phase 1)

**Contract:** `campaigns/chromium-type-phase1/CONTRACT.md` (FROZEN)
**Baseline:** `main` @ `7503ecd`
**Revision:** r2 (all 7 Gate F blockers resolved)
**Discipline:** Process Neon (`vibe-do`) — disjoint packets, cold Gate F review before Mode 3, full floor + live smoke test before Owner Gate 2.

---

## Packet Dependency Graph

```text
P1 (type-api) ──────────────────────┬──> P4 (cleanUntracked & invariants) ──┐
                                    ├──> P5 (guards, budget, explain) ──────┼──> P6 (@codkit/type-chromium & wiring) ──> P7 (floor & live smoke)
P2 (patchName, markers, ID cap) ────┤                                       │
P3 (cycle trailers, promisor tree0) ┴───────────────────────────────────────┘
```

Packets **P1, P2, P3** have strictly disjoint write sets. **P4** and **P5** have strictly disjoint write sets after P1/P2. **P6** depends on P1–P5. **P7** verifies everything end-to-end.

## Cross-Cutting Floor-Gate Constraints (All Packets)
- Every `.ts` file under `packages/*/src/` must have line 1 `/** @scope spec://codkit/<doc>#<anchor> */` resolving in `specmap.json` (`trace:check`).
- No new unregistered `codkit[A-Z]*` object/schema property names in `packages/*/src/**/*.{ts,mjs}` (`formats:check`).
- Respect `conform.toml`: keep all new files `<= 600` lines, do not push near-limit files (`containedFile.ts`, `genLicensing.ts`, `status.ts`, `treeIdentity.ts`) over limits (extract concise helpers when needed), and avoid `INVARIANT:`/`WARNING:`/`PANICS:`/`MUST:`/`NEVER:` comments in the middle third of files `>= 120` lines (`ai-native:structural`).

---

## Packets

### P1 — `@codkit/type-api` Contract Extensions
- **Dependencies:** none
- **Reads:** `packages/type-api/src/{layout,build,layers,index}.ts`, `packages/type-api/test/**`
- **Writes (disjoint):**
  - `packages/type-api/src/layout.ts`: fix `cleanupWhitelist` doc comment to match `syncEngine.ts:1805` (paths a fresh pass **keeps**); add `readonly protectNestedGitRepos?: boolean` and `readonly maxTouchedUpstreamFiles?: number` on `LayoutArea`.
  - `packages/type-api/src/build.ts`: add `GuardTestReader` (`(relativePath: string) => string | null`) and `readonly extractGuardTestIds?: (relativePaths: readonly string[], read: GuardTestReader) => readonly string[]` on `BuildArea`.
  - `packages/type-api/src/layers.ts`: add:
    - `ExplainedLayer`, `ExplainPathContext`, and `readonly explainPath?: (context: ExplainPathContext) => readonly ExplainedLayer[]` on `LayersArea`;
    - `OwnVerifyContext` (`ownFiles: readonly string[]`, `upstreamExists: (path: string) => boolean`, `patchedTargets: ReadonlySet<string>`), `OwnVerifyProblem` (`path`, `detail`, `hint`), and `readonly verifyOwn?: (context: OwnVerifyContext) => readonly OwnVerifyProblem[]` on `LayersArea` (type-agnostic hook so `type-chromium` runs `shadowRoot` orphan/collision checks directly inside `codkit verify`).
  - `packages/type-api/src/index.ts`: export all new types.
- **Acceptance check:** `npm run typecheck` + `npx vitest run packages/type-api`.

### P2 — Patch-Name `__` Bijective Escape, Extensionless/Chromium Markers, and 4-Digit ID Cap
- **Dependencies:** none
- **Reads:** `packages/codkit/src/lib/{patchFormat,containedFile,pathSafety,markers,conventionsFile,genLicensing,publishScrub}.ts`, `packages/codkit/config/conventions.json`, `packages/codkit/test/fixtures/patchText.ts`, `packages/codkit/test/unit/{patchFormat,artifactCodec,markers,conventionsFile,publishScrub}.test.ts`
- **Writes (disjoint):**
  - `packages/codkit/src/lib/patchFormat.ts`: bijective per-segment `~t`/`~u`/`~s` encode (for every non-final segment ending in `_`, escape trailing `_ -> ~s` so it never collides with the `__` join delimiter) & strict single-pass decode (rejecting empty segments, `~s` outside the end of a non-final segment, unknown `~<x>`, trailing lone `~`).
  - `packages/codkit/src/lib/containedFile.ts`: permit escaped `.ckpatch` basenames (with `~` and leading `.`/`_`/`~`) in `writeRegularFileAtomic` while preserving Windows/traversal guards and keeping `safeBasenameProblem` strict for tags/channels/inputs/bundles.
  - `packages/codkit/src/lib/markers.ts`:
    - `markerKeyOf(path)` returns exact basename when there is no `.` (`DEPS`, `OWNERS`, `METADATA`, `BUILD`, `Makefile`);
    - `markerFormFor(key, conventions)` rejects `_`-prefixed keys first, lowercases `.`-prefixed keys only, NEVER prepends `.` to bare strings (eliminating `dir/c -> .c` false matches), and looks up strictly via `Object.hasOwn(conventions.markerComment, lookupKey)` (eliminating `Object.prototype` crashes on `constructor`/`toString`);
    - fix `FORBIDDEN-TARGET` and `MARKER-MALFORMED` diagnostics (`markers.ts:100, 154`) so bare extensionless names print without a bogus leading `.`;
    - widen `markerPattern` to `[0-9]{3,4}`.
  - `packages/codkit/src/lib/conventionsFile.ts`: widen `idPatternOf` to `[0-9]{3,4}`; accept extensionless basenames (`[A-Za-z0-9][A-Za-z0-9_-]*`, no interior `.`) alongside dotted extensions in `conventionsExtensionSchema`; normalize dotted keys to lowercase before duplicate checking against shipped keys AND when storing merged `markerComment` entries (rejecting case-variant duplicates like `.foo` + `.FOO` in the same extension file).
  - `packages/codkit/config/conventions.json`: add `.c`, `.cc`, `.cpp`, `.cxx`, `.h`, `.hh`, `.hpp`, `.m`, `.mm`, `.rs`, `.mojom`, `.idl`, `.webidl`, `.gn`, `.gni`, `.py`, `.star`, `.bzl`, `.xml`, `.grd`, `.grdp`, `.xhtml`, `DEPS`, `OWNERS`, `METADATA`, `BUILD`.
  - `packages/codkit/src/lib/genLicensing.ts`: widen `idAllocator` loop from `<= 999` to `<= 9999` and update stale `"three-digit"` copy at line 261.
  - `packages/codkit/test/fixtures/patchText.ts` + unit tests in `packages/codkit/test/unit/{patchFormat,artifactCodec,markers,conventionsFile,publishScrub}.test.ts` (including updating `markers.test.ts:45, 89`, `patchFormat.test.ts:101-102`, `artifactCodec.test.ts:87`, plus tests for `a_/b`, `__init__.py`, `___`, `~`, `constructor`, `dir/c`, `DEPS`, `CK-chrome-1000`, and `publishScrub` on `DEPS`).
- **Acceptance check:** `npx vitest run packages/codkit/test/unit/patchFormat.test.ts packages/codkit/test/unit/artifactCodec.test.ts packages/codkit/test/unit/markers.test.ts packages/codkit/test/unit/conventionsFile.test.ts packages/codkit/test/unit/publishScrub.test.ts`.

### P3 — Subject-Agnostic Cycle Read Identity & Hybrid `tree:0` Promisor Support
- **Dependencies:** none
- **Reads:** `packages/codkit/src/lib/{cycleControlGit,cycleEngineTransition,cycleEngineTerminal,cycleCommit,treeIdentity,upgradeAnalysis,cause}.ts`, `packages/codkit/test/unit/{cycleControl,cause,treeIdentity,upgradeAnalysis,cycleEngineTransactions}.test.ts`
- **Writes (disjoint):**
  - `packages/codkit/src/lib/cycleControlGit.ts`: in `recognizeBump`, parse `parent ` header lines directly from `cat-file commit` to enforce `parents.length === 1` (rejecting merge commits), fast-fail on strict terminal `Codkit-Cycle: <pinKey(targetPin)>` trailer (consistent with `assertCanonicalHistoryTrailers` in `cycleCommit.ts:461-481`), keep written bump bytes 100% unchanged; verify `cat-file -e <sha>^{tree}` in `resolveTargetPin` / commit resolution.
  - `packages/codkit/src/lib/cycleEngineTransition.ts`: remove `record.subject.includes(pinKey(...))` check AND remove the now-unused `import { pinKey } from './pinIdentity.ts'` (strict `noUnusedLocals`).
  - `packages/codkit/src/lib/cycleEngineTerminal.ts`: remove `record.subject.includes(pinKey(...))` check while keeping written subjects 100% byte-identical.
  - `packages/codkit/src/lib/treeIdentity.ts` & `packages/codkit/src/lib/upgradeAnalysis.ts`: verify `cat-file -e <sha>^{tree}` during pin reachability ONLY for `config.pin.sha` / target pins (never for `upstreamAnchorCommit`, which is a commit-only ancestor in `tree:0` repos) so an unmaterialized `tree:0` commit fails fast with `CK-E-PIN-UNREACHABLE` and a `--depth=1` fetch hint.
  - `packages/codkit/src/lib/cause.ts`: check stderr for promisor missing-object / offline transport error FIRST (avoiding extra git calls on non-promisor corruption errors in `cause.test.ts`), then confirm the repo has a promisor remote before returning `{ sha: options.newPin, approx: true }`; real corruption still throws `CK-E-INTERNAL`.
  - Unit tests in `packages/codkit/test/unit/{cycleControl,cause,treeIdentity,cycleEngineTransactions}.test.ts` (byte-identical write test, reworded-bump read test, merge-commit bump refusal, promisor offline fallback vs corruption test, unmaterialized `<pin>^{tree}` refusal).
- **Acceptance check:** `npx vitest run packages/codkit/test/unit/cycleControl.test.ts packages/codkit/test/unit/cause.test.ts packages/codkit/test/unit/treeIdentity.test.ts packages/codkit/test/unit/cycleEngineTransactions.test.ts`.

### P4 — `cleanUntracked` Nested-Git Protection, Safe `:(exclude)` Pruning, `LASTCHANGE` & Ignored-Tracked Invariants
- **Dependencies:** P1
- **Reads:** `packages/codkit/src/lib/syncEngine.ts`, `packages/codkit/src/lib/saveEngine.ts`, `packages/codkit/test/unit/syncEngine*.test.ts`
- **Writes (disjoint):**
  - `packages/codkit/src/lib/syncEngine.ts`: add optional `protectNestedGitRepos = false` parameter on `cleanUntracked` (preserving backward compatibility for existing callers), passing `type.layout.protectNestedGitRepos === true` from `runSync`; memoize ancestor `.git` (directory or regular file) checks; compute safe literal root-anchored directory `:(top,literal,exclude)<dir>` pathspecs verified via `lstatSync(...).isDirectory()` and disjoint from any `ownedRoot` with `buildOutputs`, passing `['--', '.', ...excludes]` to `git ls-files --others --ignored --exclude-standard -z`.
  - New test suite `packages/codkit/test/unit/chromiumHardening.test.ts`: tests nested `.git` dir & `.git` pointer file survival on `--fresh`, `:(exclude)` safety with `/out*/` and regular file named `out`, `LASTCHANGE` invariant (zero `Change-Id:` in generated commits), byte-identical single-repo generated-branch SHAs, ignored gitlink (`mode 160000`) + ignored tracked regular file through `load` and `save`.
- **Acceptance check:** `npx vitest run packages/codkit/test/unit/chromiumHardening.test.ts packages/codkit/test/unit/syncEngine*.test.ts`.

### P5 — Pluggable Guard-Test Extractor, `verifyOwn`, `maxTouchedUpstreamFiles` Budget, and `codkit explain`
- **Dependencies:** P1, P2
- **Reads:** `packages/codkit/src/lib/{inventory,verifyEngine,imagesetEngine,messages,argv}.ts`, `packages/codkit/src/commands/status.ts`, `packages/codkit/src/main.ts`, `packages/codkit/test/unit/messages.test.ts`, `tools/generate-codkit-docs.mjs`
- **Writes (disjoint):**
  - `packages/codkit/src/lib/messages.ts` & `packages/codkit/test/unit/messages.test.ts`: add `'PATCH-BUDGET'` error code to both.
  - `packages/codkit/src/lib/inventory.ts`, `packages/codkit/src/lib/verifyEngine.ts`, `packages/codkit/src/lib/imagesetEngine.ts`:
    - wire `ownTestIds(patchesDir, type?)` across all three callers to delegate to `type.build.extractGuardTestIds(paths, lazyRead)` when present (default TS/JS AST otherwise);
    - count distinct touched upstream files across `delta/patches`, `delta/rules`, `delta/overlays`, `delta/resources`, `delta/removed.json` (shared helper, e.g. in `inventory.ts` or new `touchedUpstream.ts`), enforcing `CK-E-PATCH-BUDGET` in `verifyEngine.ts` when `type.layout.maxTouchedUpstreamFiles` is exceeded;
    - invoke `type.layers.verifyOwn?` inside `verifyEngine.ts` (reporting orphan/collision findings cleanly).
  - `packages/codkit/src/commands/status.ts`: print `touched upstream files N/M` and include `touchedUpstreamFiles` + `maxTouchedUpstreamFiles` in `--json` when `type.layout.maxTouchedUpstreamFiles !== undefined` (keeping `status.ts` minimal via the shared helper).
  - `packages/codkit/src/lib/explainEngine.ts` (<= 600 lines, `@scope spec://codkit/modules/codkit/PROP-007#root`, zero unregistered `codkit[A-Z]*` keys) + `packages/codkit/src/commands/explain.ts` (`codkit explain <upstream-path> [--no-blame]`): reports layers in application order, calls `type.layers.explainPath?`, and attributes line ranges via `git blame --porcelain` when the generated branch is loaded (offline, `--json`).
  - `packages/codkit/src/lib/argv.ts` & `packages/codkit/src/main.ts`: register `--no-blame` boolean flag and `explainCommand`.
  - `tools/generate-codkit-docs.mjs`: add `commandGuidance['explain']`, `PATCH-BUDGET` FAQ entry, and update stale `"three-digit"` copy at line 678.
  - New test suite `packages/codkit/test/unit/explain.test.ts` + budget, `verifyOwn`, and guard-extractor unit tests.
- **Acceptance check:** `npx vitest run packages/codkit/test/unit/explain.test.ts packages/codkit/test/unit/messages.test.ts packages/codkit/test/unit/verifyEngine.test.ts packages/codkit/test/unit/inventory.test.ts`.

### P6 — `@codkit/type-chromium` Package, Wiring, Receipts, and Docs
- **Dependencies:** P1, P2, P3, P4, P5
- **Reads:** `packages/type-npm-package/**`, `packages/codkit/config/type-registry.json`, `package.json`, `packages/codkit/package.json`, `.github/workflows/release.yml`, `packages/codkit/test/unit/typeRegistry.test.ts`, `packages/codkit/test/e2e/types.test.ts`, `tools/build-npm-package.mjs`, `tools/test/npm-package.test.mjs`, `specmap.json`
- **Writes (disjoint):**
  - Create `packages/type-chromium/`:
    - `package.json` (`"files": ["bin", "dist", "src", "npm-shrinkwrap.json", "README.md", "LICENSE.md", "type-manifest.json"]`), `type-manifest.json`, `tsconfig.json`, `tsconfig.runtime.json`, `vitest.config.ts`, `README.md`, `LICENSE.md`, `npm-shrinkwrap.json` (third-party deps only: `zod`)
    - `src/{index,configSchema,identity,layout,layers,build,advisory,licensing,conventions,standards,generators}.ts` (every `.ts` <= 600 lines, valid `@scope spec://codkit/modules/codkit/PROP-016#...` line 1, zero unregistered `codkit[A-Z]*` keys; implements `verifyOwn` + `explainPath` for `shadowRoot`, gtest+Python+TS `extractGuardTestIds`, `maxTouchedUpstreamFiles`, `protectNestedGitRepos: true`, `gn.cycleGates` via `ownTests`, `args.gn` + `gclient` commands, 4 `AdvisoryReader`s, `dependencyProofForTree`)
    - `bin/write-args-gn.mjs` (deterministic atomic write-if-changed `args.gn` generator)
    - `bin/gclient-sync.mjs` (pinned `depot_tools` `.disable_auto_update`, `.gclient` synthesis, guard->detach->`gclient sync`->`runhooks`->`saved-by-gclient-*` loud check)
    - `test/typeChromium.test.ts` (comprehensive unit suite + `projectTypeProblems(projectType)` === `[]`)
  - Workspace wiring:
    - create workspace symlink `node_modules/@codkit/type-chromium -> ../../packages/type-chromium` and update root `npm-shrinkwrap.json`;
    - update root `package.json` (`runtime:build`, `typecheck`), `packages/codkit/package.json`, `packages/codkit/config/type-registry.json` (add `chromium`), `.github/workflows/release.yml`, `packages/codkit/test/unit/typeRegistry.test.ts`, `packages/codkit/test/e2e/types.test.ts`, `tools/build-npm-package.mjs`, `tools/test/npm-package.test.mjs`;
  - Build & refresh in exact required order:
    1. `npm run runtime:build` (compiles `packages/*/dist` including `packages/codkit/dist/main.js` and runs `npm run types:refresh`);
    2. `node tools/generate-codkit-docs.mjs` (updates `docs/codkit/reference/{commands,conventions,faq}.md` from the freshly built `dist/main.js`).
- **Acceptance check:** `npm run runtime:build && npm run typecheck && npm run types:check && npm run docs:check && npm run trace:check && npm run formats:check && npx vitest run packages/type-chromium packages/codkit/test/unit/typeRegistry.test.ts packages/codkit/test/e2e/types.test.ts`.

### P7 — Full Floor, Supply Kit, Live Read-Only Checks & Live Offline Chromium Smoke Test
- **Dependencies:** P6
- **Actions (read-only on VCode, `runpm`, and clean restore on `/data/chromium/src`):**
  1. `npm run floor`
  2. `npm run supply:check`
  3. `npm run kit && npm run release:npm -- --smoke-test` (6/6 types verified)
  4. Live read-only `codkit check-tree --offline` + `codkit verify --offline` on VCode (`/fast/git/sbt/vcode` against `clean/vscode` and `clean/vscode-no-lfs`) and `runpm` (`/fast/git/sbt/runpm-patch` against `/fast/git/sbt/runpm`).
  5. Live offline smoke test on `/data/chromium/src` using a disposable patchset under `/data/tmp/chromium-smoke-patchset/`: `check-tree` -> `load` (assert clean `git -C /data/chromium/src status`) -> 1-line edit in `chrome/` -> `save` -> `verify` -> `explain` (text + `--json` + blame) -> measured dry-run `cycle` / `forecast` across `159.0.8154.113 -> 160.0.8195.60` -> restore `/data/chromium/src` cleanly back to detached `160.0.8195.60` and remove `/data/tmp/chromium-smoke-patchset/`.
  6. Present Owner Gate 2 preview (diffs, test outputs, timings, coverage) and stop for explicit owner approval before committing/closing.
