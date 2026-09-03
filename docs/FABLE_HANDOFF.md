# Asset Studio plugin: status and review guide

Updated 2026-09-03, branch `feat/plugin-marketplace-asset-studio`.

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

- The frame document. The studio runs in a `sandbox="allow-scripts allow-downloads"` iframe with
  an opaque origin, so it can fetch nothing: `vite.plugin.config.ts` builds it as **one
  self-contained HTML file** (`dist-plugin/asset-studio.html`: the host runtime inlined, the
  upstream `client.js` appended verbatim as a second inline module script, the stylesheet inlined),
  `pluginAssetOrigin.ts` fetches it once at boot and hands it to `iframe.srcdoc`, and the shipped
  CSP names the two inline scripts' sha256 hashes -- `scripts/plugin-frame-csp.mjs` computes them,
  `scripts/tauri.mjs` (what `pnpm tauri` runs) passes the extended policy to the Tauri CLI as a
  `--config` overlay, and `e2e/csp.spec.ts` uses the same function. Two earlier shapes were
  abandoned for cause: a same-origin URL is `Origin::Local` to Tauri's IPC and would inherit the
  window's capabilities; a loopback `http://` server is mixed content under WebKit's secure
  `tauri://` page and renders as a black pane on macOS.
- The entry point is the session header's plugins menu (a puzzle icon at the right end of the row):
  one item per enabled plugin editor contribution, and "Manage plugins…" into the Plugin Store for
  the plugins that are bundled but off.

Project data stays in the upstream format, under `.cadre/asset-studio/` in the session workspace
(the upstream package's `storageDir` option, added in 0.2.1; its own default is `.dsh/asset-studio/`,
and `plugins/asset-studio/storage.mjs` moves a store an earlier build left there). Uploads are
staged through `fs.writeFile` under `.cadre/asset-studio/.import-tmp/` and imported by path; the
service deletes the staged copy.

## Desktop Pet (second bundled plugin, 2026-09-03)

`plugins/desktop-pet/` is the first `widget` contribution and the proof that a second plugin is a
registry entry rather than a second host: `manifest.json` (no permissions, one widget), `sprites.webp`
(24 poses cut from the supplied sheet, background removed, 6 x 4 cells of 264 x 256), `contract.ts`
(the three `pet.*` methods, the `PetState` the host answers, the pose table) and `browser.ts` (the
frame: a poll loop over the bridge, a pose scheduler per mood, drag/poke/hide gestures).

- **Host side.** `components/PluginWidgetLayer.tsx` mounts one fixed box per enabled, shown widget of
  the active session's machine and reuses `PluginFrameController` unchanged, so a widget is granted a
  frame under exactly the conditions an editor tab is. `plugins/desktopPetBridge.ts` answers
  `pet.state` from the store (`plugins/petMood.ts` maps `sessionActivity` + `permissionBarState` +
  the summary to a mood), `pet.move` and `pet.hide` write the per-viewer preference in
  `workbench/pluginWidgets.ts` (localStorage). The daemon only embeds the manifest
  (`crates/cadred/src/plugins.rs`); no `plugin.call` is ever sent for the pet.
- **Menu.** The session header's plugins menu lists widget contributions as checkboxes
  (`pluginWidgetActions`), beside the editor items. Hiding is a viewer preference; disabling is the
  machine's roster, and it removes the widget everywhere.
- **Build.** `vite.plugin.config.ts` now builds the frame named by `CADRE_PLUGIN_FRAME`, and
  `scripts/build-plugin-frames.mjs` runs it once per frame (Rollup allows `inlineDynamicImports` for
  one input). The sprite sheet is inlined as a `data:` URL (`assetsInlineLimit`); `plugin-frame-csp.mjs`
  hashes every `dist-plugin/*.html`. Scenario `buddy-desktop-pet`; e2e `plugin-widget.spec.ts`.

## Deferred (v1)

Pet/Theme fixtures (removed), MCP tools, remote marketplace,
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
6. `packages/client/vite.plugin.config.ts` and `scripts/plugin-frame-csp.mjs` — the single-file
   frame and its hashes. The upstream client registers itself through `window.__ModuleLoader__` as
   it runs, so it must stay a separate script after the one that installs the loader; a bundled
   dynamic `import()` of it is hoisted by `inlineDynamicImports` to run first, and fails.

## Frame constraints that bit (2026-09-03)

- The sandboxed frame cannot show `window.prompt`/`window.confirm` (no `allow-modals`), and wry
  0.55's WebKit view has no JavaScript-dialog delegate anyway, so the upstream's New / Rename /
  Archive / Remove-from-canvas did nothing on macOS. `scripts/plugin-frame-upstream.mjs` rewrites
  those four call sites at build time to `await __cadreDialogs.*`, a plain-DOM dialog `browser.tsx`
  installs before the upstream script runs; the replacement counts are asserted so an upstream bump
  cannot silently ship dead buttons. No `<form>` in that dialog: without `allow-forms` a submission
  is swallowed before any handler runs.
- Upload failed with ENOENT on every fresh workspace: `fs.writeFile`'s `create` makes the file, not
  its parents. `assetStudioTransfers.upload` now `fs.mkdir`s `.cadre/asset-studio/.import-tmp/`
  (recursive) first. `e2e/plugin-real-daemon.spec.ts` drives create, edit, download, upload,
  rename, new, archive and remove against the real service.
- Plugin settings are configured from the GUI (2026-09-03): a manifest may declare `settings`
  (`text` / `secret` / `select` fields, with `labels` translations), the Plugin Store's details
  drawer renders them, and `machine.plugins.config.read` / `.write` store values in
  `<state_dir>/<pluginId>.json` (the file the service already reads) and secrets in
  `<state_dir>/<pluginId>.secrets.json` (`0o600`, names-only over the wire). Asset Studio declares
  provider / baseUrl / model / apiKey; `credentials.rs` reads that `apiKey` first, then the
  `credentialProfile` provider profile, then the environment variable. `~/.cadre/asset-studio.json`
  on the development Mac still says `{"provider":"deterministic"}` (every generation returns the
  built-in placeholder sprite) until it is changed there.

## Known gaps

- `browser.tsx`'s fake DSH context implements only what the upstream bundle reads today; a new
  upstream release may read more. The e2e `plugin-real-daemon.spec.ts` is the guard.
- The Windows `bundled_strips_the_windows_verbatim_prefix` test in `src-tauri/src/paths.rs` fails
  on macOS at `main` too (it is not `cfg(windows)`-gated); unrelated to this branch.
- `cadred`'s `http::tests::the_trust_decision_is_resolved_once_and_reused` needs the macOS keychain
  and fails in a sandbox that cannot read it; unrelated to this branch.
