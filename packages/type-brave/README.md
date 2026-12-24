# @codkit/type-brave

Official `codkit` project type (`"type": "brave"`) for fork-over-fork browser products built on top of Brave (`brave-core`) and Chromium Stable.

## Capabilities

- **Pure-Git deterministic `upstream-base` materialization**: applies `brave-core`'s `patches/.repositories.cfg` patches and `chrome/VERSION` update as one commit per patch file via `git fast-import` with zero `Change-Id:` trailers and zero third-party Node/npm/Python toolchain invocations during `codkit load`.
- **Origin-first decommercialization**: merges `BRAVE_ORIGIN_DECOMMERCIALIZE_ARGS` (`is_brave_origin_branded = true` and 16 commercial feature toggles disabled) by default into `args.gn`, keeping patches for only what build flags cannot remove.
- **Collision guards & layered explain**: refuses hand-edits to Plaster-owned `.patch` files and `shadowRoot` collisions with `brave/chromium_src`, and reports `upstream-patch`, `upstream-plaster`, `upstream-shadow`, `patch`, and `shadow-override` offline in `codkit explain`.
- **Excluded `//brave` nested repository**: treats `src/brave` as a first-class patchable repository (`# repo: //brave`) while keeping it excluded in `src/.git/info/exclude` instead of staging a `160000` gitlink.
- **Dual-upstream licensing & advisory**: declares Chromium (`BSD-3-Clause`) and `brave-core` (`MPL-2.0`) upstream licences and tracks 8 Chromium + Brave upgrade signals.
