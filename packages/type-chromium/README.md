# `@codkit/type-chromium`

Official Codkit project type (`id: "chromium"`) for Chromium-family browser forks.

## Capabilities

- **Identity**: 4-part Chromium tags (`<major>.<minor>.<build>.<patch>`) and tree fingerprints (`chrome/VERSION`, `DEPS`, `BUILD.gn`, `chrome/`).
- **Layout**: nested Git repo protection (`protectNestedGitRepos: true`), Chromium build/gclient cleanup whitelist, optional `maxTouchedUpstreamFiles` budget, and opt-in `shadowRoot` (`chromium_src`-style shadow overrides verified against upstream and reported in `codkit explain`).
- **Build & Test**: deterministic `args.gn` writer (`bin/write-args-gn.mjs`), guarded `gclient sync` handshake (`bin/gclient-sync.mjs`), configurable GN `targets` and `cycleGates`, plus multi-language guard-test ID extraction (GoogleTest C++, Python `unittest`, TypeScript/JavaScript).
- **Upgrade Advisory**: tracks `chrome/VERSION`, `v8_revision`, Clang revision, and Rust revision across pins.
- **Licensing**: supports both replacement profiles and upstream-preserving BSD-3-Clause forks.
