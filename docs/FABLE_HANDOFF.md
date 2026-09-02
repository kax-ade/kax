# Asset Studio plugin: status and review guide

Updated 2026-09-02, branch `feat/plugin-marketplace-asset-studio`.

## What this is

CADRE hosts the upstream DSH Asset Studio (`dsh-game-asset-studio` 0.2.0) as a **thin plugin**:

- `plugins/asset-studio/` is the versioned package: the upstream tarball under `vendor/`, a
  `manifest.json` the daemon embeds, `browser.tsx` (an iframe adapter that loads the upstream
  `client.js` unchanged and maps its remote calls onto CADRE's MessagePort bridge) and
  `service.mjs` (a Node child that calls the upstream `core` over a length-prefixed stdio frame).
- The daemon (`crates/cadred/src/asset_studio/`) keeps only what a host owns: session → workspace
  → role authorisation (`authz.rs`), per-operation credential injection (`credentials.rs`), the Node
  child's lifecycle (`supervisor.rs`), download capabilities (`tokens.rs`) and a router that forwards
  `plugin.call` params and answers as opaque JSON (`router.rs`). Every result is
  `{ ok: true, value } | { ok: false, error }` in `plugin.result`; `plugin.error` is reserved for a
  call that could not be routed (unknown plugin, plugin disabled).
- The client keeps the generic plugin bridge, pane and registry, plus one small contract module
  (`packages/client/src/plugins/assetStudioContract.ts`) holding the method allowlist, the write
  table, the download token shape and the envelope. `@cadre/protocol` carries only the generic
  `plugin.*` messages and the plugin manifest; the Asset Studio domain schema was removed.
- The desktop build (`packages/client/scripts/pack-sidecar.mjs`) installs the plugin into
  `src-tauri/plugin-bundles/asset-studio` with a hoisted `node_modules` (sharp resolved for the
  target), downloads the pinned Node 22 runtime as a second `externalBin`, and the app hands both
  locations to the daemon as `CADRE_PLUGIN_ROOT` / `CADRE_PLUGIN_NODE`. In a checkout the daemon
  walks up from its own binary to `plugins/asset-studio/service.mjs`.

Project data stays in the upstream format, `.dsh/asset-studio/` under the session workspace.
Uploads are staged through `fs.writeFile` under `.cadre/asset-studio/.import-tmp/` and imported by
path; the service deletes the staged copy.

## Deferred (v1)

Pet/Theme fixtures (removed), `.dsh` → `.cadre` data migration, MCP tools, remote marketplace,
Asset Studio over a relay (refused explicitly by `RelayAssetStudioHost`, never dropped).

## Where to look first when reviewing

1. `crates/cadred/src/asset_studio/supervisor.rs` — malformed answers kill the child; `disable`
   kills an in-flight call's child immediately and bumps the generation the call was admitted under.
2. `crates/cadred/src/asset_studio/router.rs` — `access_of` is the write table the client copies;
   `download` streams 256 KiB frames after redeeming a token bound to connection, session, plugin
   instance and service run.
3. `plugins/asset-studio/service.mjs` — three helpers (`sha256`, `animationDirection`,
   `fencedWorkspacePath`) are transcribed from upstream `core`, which uses but does not export them.
4. `plugins/asset-studio/browser.tsx` — preview URLs are cached per version and revoked on dispose;
   `host.sendAgent` types into the session, `host.preview` fetches bytes, `host.close` closes the tab.
5. `packages/client/scripts/pack-sidecar.mjs` — the packaging: standalone `pnpm install` (never
   `pnpm deploy`, which poisons the workspace's `node_modules`), target-arch `sharp`, pinned Node.

## Known gaps

- `browser.tsx`'s fake DSH context implements only what the upstream bundle reads today; a new
  upstream release may read more. The e2e `plugin-real-daemon.spec.ts` is the guard.
- The Windows `bundled_strips_the_windows_verbatim_prefix` test in `src-tauri/src/paths.rs` fails
  on macOS at `main` too (it is not `cfg(windows)`-gated); unrelated to this branch.
- `cadred`'s `http::tests::the_trust_decision_is_resolved_once_and_reused` needs the macOS keychain
  and fails in a sandbox that cannot read it; unrelated to this branch.
