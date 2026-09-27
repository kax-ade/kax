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
  locations to the daemon as `CADRE_PLUGIN_ROOT` / `CADRE_PLUGIN_NODE`. The daemon never walks to a
  hard-coded script path: it reads the package roster (`crates/cadred/src/plugins/packages.rs`) and
  runs the `service.entry` the package's `manifest.json` names, from the package's own directory. In a
  checkout that root is `plugins/*/dist/` -- the output of
  `node packages/client/scripts/build-plugin-packages.mjs`, which must be run before the dev daemon
  can find any service (spec 2026-09-08 §2.1, §2.4).

- The frame document. The studio runs in a `sandbox="allow-scripts allow-downloads"` iframe with
  an opaque origin, so it can fetch nothing: `vite.plugin.config.ts` builds it as **one
  self-contained HTML file** (`plugins/asset-studio/dist/frame/asset-studio.editor.html`: the host
  runtime inlined, the upstream `client.js` appended verbatim as a second inline module script, the
  stylesheet inlined). Since plan 1 of the plugin-packages design (2026-09-08 §3.3) that document is
  **not** hashed and is not the iframe's `srcdoc`: the app ships one hashed frame, the loader
  (`dist-plugin/plugin-frame-loader.html`, `workbench/pluginFrameLoader.ts` fetches it once at boot),
  the pane reads the studio's document from its machine (`machine.plugins.asset.read`) and the bridge
  posts it to the loader, which runs its module scripts as `blob:` imports -- hence `script-src …
  blob:`. `scripts/plugin-frame-csp.mjs` hashes the loader alone, `scripts/tauri.mjs` (what
  `pnpm tauri` runs) passes the extended policy to the Tauri CLI as a `--config` overlay, and
  `e2e/csp.spec.ts` uses the same function. Two earlier shapes were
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
  `scripts/build-plugin-packages.mjs` runs it once per frame into `plugins/<dir>/dist/frame/` (Rollup
  allows `inlineDynamicImports` for one input). The sprite sheet is inlined as a `data:` URL
  (`assetsInlineLimit`); `plugin-frame-csp.mjs` hashes only the loader, never a package's frame.
  Scenario `buddy-desktop-pet`; e2e `plugin-widget.spec.ts`.

## Gear Zero Theme (third bundled plugin, 2026-09-03)

`plugins/zero-theme/` is the first `theme` contribution and a manifest-only plugin: no frame, no
bundle, no CSP hash, no `plugin.call`. The daemon embeds the manifest (`crates/cadred/src/plugins.rs`)
and the client turns the contribution into a theme.

- **Protocol.** `PluginContributionTheme` carries a whole theme -- `radius`, `density`, `light` and
  `dark` palettes in the client's own field names, optional `fonts` and `surface` -- as hex colours and
  `px`/`rem` lengths only. A manifest is data, not a stylesheet: no `url()`, no `calc()`, no font
  stacks. Regenerate the Rust with `cargo run -p cadre-protocol --bin generate` after touching it.
- **Availability is a derivation.** `theme/availableThemes.ts::selectAvailableThemes` is the built-ins,
  then `store.userThemes`, then `theme/pluginThemes.ts::pluginThemes(localRoster)` (enabled plugins of
  the local machine only). The list used to be stored state written from two places, and the async
  user-theme load clobbered the other writer; there is no `availableThemes` field any more. A plugin
  theme's id is its contribution id in kebab-case (`zero-theme.zero` -> `zero-theme-zero`).
- **Disabling the plugin** leaves `themeId` dangling on purpose: `startThemeBootstrap` paints the
  first built-in, Appearance's Select shows what is painted, and re-enabling restores the choice.
- **Pop surfaces.** `resolveTheme` emits `--surface-border-width` (default `0px`), `--shadow-pop`
  (default `0 0 #0000`, the offset shadow in `var(--border)` otherwise) and `--surface-style`, which
  `apply.ts` mirrors to `data-surface` on `<html>`. Raised primitives (button variants, input, select,
  popover, dropdown, dialog, the card panels) carry the `surface-pop` class from `styles.css`; its
  shadow rule is gated on `[data-surface="pop"]` so `shadow-*` utilities keep painting in every other
  theme. The built-ins are pixel-identical to before.
- **Fonts** are a recommendation. `store.fonts` is its own preference; the only thing that applies a
  theme's fonts is the Plugin Store drawer's Apply button. Space Grotesk and Space Mono are bundled
  via `@fontsource`; Noto Sans SC is not (CJK falls back to the system font).
- **Palette.** The site's raw values fail three of `contrast.ts`'s floors (white on `#2a78d6` is 4.42,
  its amber 3.29 on paper, its red 4.40), so the manifest ships `#2368c4` / `#8a6400` / `#b8323d`, and
  `theme/pluginThemes.test.ts` holds the manifest to `paletteContrastFailures` like a built-in.
  Scenarios `buddy-zero-theme`, `buddy-zero-theme-dark`, `plugin-store-zero-theme-*`; e2e
  `plugin-theme.spec.ts`.

## UI Studio (fourth bundled plugin, 2026-09-04)

`plugins/ui-studio/` hosts the upstream DSH plugin `ui-studio` 0.6.0 (a Godot 4
asset library and screen-design canvas with an agent handoff contract) the way Asset Studio is
hosted: the upstream tarball under `vendor/`, a `manifest.json` the daemon embeds, `browser.tsx`
(the frame) and `service.mjs` (the Node child). It is the second plugin with a `service`, and the
proof that a second service plugin is a router and a bundle rather than a second host.

- **Service.** The upstream host is a DSH plugin: `apply(ctx, config)` registers one RPC handler
  on `/ui-studio` and resolves a project from `ctx.agents.get(sessionId).session.header.cwd`
  or `ctx.workspaceRegistry.get(workspaceId).path`. `service.mjs` gives it a fake context whose
  registry knows exactly the workspaces of the requests in flight: the browser's own `sessionId` /
  `workspaceId` are **dropped** from every payload and replaced by a per-request id that resolves
  to the workspace the daemon authorised. The endpoint *is* the `plugin.call` method; the answer is
  the upstream `RpcResult` untouched, wrapped as `{ ok: true, value }` by the daemon. A changed
  `godotPath` / `renderTimeoutMs` (the two Plugin Store settings, handed over as `config`) disposes
  the upstream instance and re-applies it, since it memoises the discovered binary and its render
  service. `service.test.mjs` drives the child over the real frame against the upstream's own
  fixture project (`test-fixtures/godot-project/`).
- **Daemon.** UI Studio has no Rust of its own any more (`crates/cadred/src/ui_studio.rs` was
  deleted by plan 1 of the plugin-packages design). It runs on the **generic Node router**,
  `crates/cadred/src/plugins/node_service.rs`, which serves any package whose manifest declares a
  `node` service: the endpoint allowlist (27) and its write half (11: layouts, drafts, designs,
  exports, context preferences) are the `methods[].access` entries of
  `plugins/ui-studio/manifest.json`, not a Rust table. No credentials, no download tokens. The
  launcher is handed a `ServiceLocator` that resolves the package's `service.entry` from the roster
  (`plugins/packages.rs`), so there is no per-plugin script path in Rust at all: the app hands down
  `plugin-bundles/` as `CADRE_PLUGIN_ROOT` (`src-tauri/src/paths.rs`), and a checkout uses
  `plugins/*/dist/`. `DaemonHost` gates it on the roster exactly as it gates the studio; the relay
  decorator refuses both service plugins by id.
- **Frame.** The upstream client registers DSH slots; only `conversation.view` is mounted, with a
  `connection.rpc.call` that goes over the bridge and a session scope whose conversation `send` is
  `host.sendAgent`. Two size rules the studio's bridge did not need: every answer travels as UTF-8
  JSON in a **binary** bridge result (a rendered scene is a PNG data URL, far above the 64 KiB
  inline bound), and a payload above 48 KiB is staged as a blob and named by id (an export carries
  two data URLs). The bridge, dialogs and `randomId` moved into `plugins/frame-runtime/`
  (`@cadre/plugin-frame-runtime`), which both frames import; `scripts/plugin-frame-upstream.mjs`
  is now a table of patches per frame (`window.prompt` in the upstream's *Create blank layout*).
- **Build.** `plugin-frames.json` entries name their `package`, so `vite.plugin.config.ts` resolves
  each upstream script from the plugin that depends on it; `pack-sidecar.mjs` packs every entry of
  `SERVICE_PLUGINS` into `plugin-bundles/<id>/` (workspace deps filtered out, per-plugin required
  files checked) and `tauri.conf.json` ships both. CSP hashes went from three to five.
- **Tests.** Scenarios `buddy-ui-studio-pane` / `-open` over `scenarios/uiStudioFixture.ts`
  (layered on the studio fixture's runtime, answering only its own plugin's calls); e2e
  `plugin-ui-studio-real-daemon.spec.ts` installs the plugin from the Plugin Store and asserts the
  upstream view discovers the fixture project through the real daemon and service.

Known gaps, deliberate:

- The upstream writes its layouts, drafts and exported contracts under **`.ui-studio/`** in
  the game repo, hard-coded in six modules, and the exported `agent-instructions.md` names that
  directory as part of the handoff contract. Not moved under `.cadre/` (the studio's store was);
  doing so is an upstream change.
- `resolveProject` writes a `project.json` marker into `.ui-studio/` on first use, so a
  *read* endpoint may create that directory. The daemon's role check gates writes by endpoint, not
  by what the upstream then does. Unreachable in v1 -- a relay caller is refused before authz and a
  local connection holds the owner role -- but the day an observer can reach the service, every
  project-resolving endpoint has to be treated as a write, or the marker moved out of the upstream.
- One call or one answer carries at most 8 MiB of JSON (`UI_STUDIO_MAX_PAYLOAD_BYTES`, the
  daemon-to-service frame's `MAX_JSON_BYTES`), refused in the frame and in the bridge before staging
  rather than bounced by the daemon. An export with two 1152x648 PNG data URLs is a few MiB.
- The daemon kills an idle or disabled service with SIGKILL, which skips the upstream's exit hook.
  Its Godot worker exits when its TCP peer goes away, but a temporary mirror under
  `$TMPDIR/ui-studio-*` may be left for the upstream's own watcher to remove next time.
- The frame does not know the host's theme; the view paints its light palette.

## 3d-previewer (fifth bundled plugin, 2026-09-05)

`plugins/3d-previewer/` hosts `pbr-render` as one read-only editor. The vendored
`0.1.0-cadre.1` build extends upstream 0.1.0 with animation playback and exports its bundled
assets for sandboxed hosts. The companion checkout lives at `gear-cadre-plugin/3d-previewer`
on `codex/gear-cadre-integration`; the vendor directory carries a readable source patch.
The Cadre plugin is named `3d-previewer`; the upstream package keeps its `pbr-render` identity.

- **Animation.** GLB/glTF and FBX clips run through Three's AnimationMixer. The first valid clip
  loops at 1×; pause/resume, clip selection and 0.25×–2× speed are available when clips exist.
  Changing clips preserves pause/speed and resets time; changing models resets playback. Animated
  subjects keep a fixed camera by default, while static models retain the turntable. Cleanup stops
  the mixer, releases model resources and cancels a viewer whose model is still loading.
- **Review gallery.** `buddy-3d-previewer-open` includes three original offline GLBs under
  `assets/examples/`: Orbital Engine, Neon Bot and Prismatic Bloom. Each has multiple named
  animation clips and PBR materials. The existing textured static GLB/glTF fixtures remain in the
  list for regression checks. These examples belong to the scenario harness, not user workspaces.

- **Frame.** `browser.ts` installs the upstream module loader, then the build appends three scripts
  in order: adapter, engine, upstream client. Two counted source patches reuse the preloaded engine
  and accept CADRE's synthetic model URL; a changed upstream release fails the build if either site
  moves. The opaque `srcdoc` frame remains `sandbox="allow-scripts"` and refuses every fetch except
  a model/resource URL it minted or one of the five known HDR paths.
- **Filesystem boundary.** `pbr.list` scans only the active session cwd, to depth 6 / 5,000 entries /
  300 models, skipping dot directories, `node_modules`, `target`, `dist` and `build`. Each file is
  capped at the bridge's 32 MiB binary limit and one model plus resources at 128 MiB. glTF external
  buffers/textures must be named by the document; FBX, which has no cheap manifest pass, may read
  only allowlisted texture extensions below its own directory. Every path is normalized and fenced
  again by cadred's granted roots.
- **Build cost.** Five HDR files add 7.38 MiB and the self-contained renderer frame adds 0.86 MiB;
  the desktop bundle measures 27.45 MiB, so `bundle-budget.mjs` moves from 17.5 to 28.0 MiB. All six
  files stay off first paint and are requested only after an enabled 3d-previewer tab opens.
- **Tests.** `threeDPreviewerBridge.test.ts` covers scan/resource/size/path fences and bundled HDR reads;
  `plugin-3d-previewer.spec.ts` draws both an embedded-texture GLB and an external-resource glTF with
  upstream material/environment controls; `csp.spec.ts` runs adapter, engine and upstream client
  under the shipped policy. Scenario `buddy-3d-previewer-open` is the visual review surface.

## Deferred (v1)

MCP tools, remote marketplace,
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
