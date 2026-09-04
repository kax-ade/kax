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

## Godot Design (fourth bundled plugin, 2026-09-04)

`plugins/godot-ui-design/` hosts the upstream DSH plugin `dsh-godot-ui-design` 0.5.0 (a Godot 4
asset library and screen-design canvas with an agent handoff contract) the way Asset Studio is
hosted: the upstream tarball under `vendor/`, a `manifest.json` the daemon embeds, `browser.tsx`
(the frame) and `service.mjs` (the Node child). It is the second plugin with a `service`, and the
proof that a second service plugin is a router and a bundle rather than a second host.

- **Service.** The upstream host is a DSH plugin: `apply(ctx, config)` registers one RPC handler
  on `/godot-ui-design` and resolves a project from `ctx.agents.get(sessionId).session.header.cwd`
  or `ctx.workspaceRegistry.get(workspaceId).path`. `service.mjs` gives it a fake context whose
  registry knows exactly the workspaces of the requests in flight: the browser's own `sessionId` /
  `workspaceId` are **dropped** from every payload and replaced by a per-request id that resolves
  to the workspace the daemon authorised. The endpoint *is* the `plugin.call` method; the answer is
  the upstream `RpcResult` untouched, wrapped as `{ ok: true, value }` by the daemon. A changed
  `godotPath` / `renderTimeoutMs` (the two Plugin Store settings, handed over as `config`) disposes
  the upstream instance and re-applies it, since it memoises the discovered binary and its render
  service. `service.test.mjs` drives the child over the real frame against the upstream's own
  fixture project (`test-fixtures/godot-project/`).
- **Daemon.** `crates/cadred/src/godot_ui_design.rs` is a `Router` built from Asset Studio's own
  pieces -- `StudioAuthorizer`, `Supervisor`, `NodeLauncher`, `StudioError`, the `reply` envelope --
  with its own endpoint allowlist (27) and write half (11: layouts, drafts, designs, exports,
  context preferences). No credentials, no download tokens. `NodeLauncher::new` now takes the plugin
  id and resolves `CADRE_PLUGIN_ROOT/<id>/service.mjs` (the app hands down `plugin-bundles/`,
  not one plugin's directory -- `src-tauri/src/paths.rs`), else `plugins/<id>/service.mjs` in a
  checkout. `DaemonHost` gates it on the roster exactly as it gates the studio; the relay decorator
  refuses both service plugins by id.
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
- **Tests.** Scenarios `buddy-godot-design-pane` / `-open` over `scenarios/godotUiDesignFixture.ts`
  (layered on the studio fixture's runtime, answering only its own plugin's calls); e2e
  `plugin-godot-real-daemon.spec.ts` installs the plugin from the Plugin Store and asserts the
  upstream view discovers the fixture project through the real daemon and service.

Known gaps, deliberate:

- The upstream writes its layouts, drafts and exported contracts under **`.dsh-godot-design/`** in
  the game repo, hard-coded in six modules, and the exported `agent-instructions.md` names that
  directory as part of the handoff contract. Not moved under `.cadre/` (the studio's store was);
  doing so is an upstream change.
- `resolveProject` writes a `project.json` marker into `.dsh-godot-design/` on first use, so a
  *read* endpoint may create that directory. The daemon's role check gates writes by endpoint, not
  by what the upstream then does. Unreachable in v1 -- a relay caller is refused before authz and a
  local connection holds the owner role -- but the day an observer can reach the service, every
  project-resolving endpoint has to be treated as a write, or the marker moved out of the upstream.
- One call or one answer carries at most 8 MiB of JSON (`GODOT_UI_DESIGN_MAX_PAYLOAD_BYTES`, the
  daemon-to-service frame's `MAX_JSON_BYTES`), refused in the frame and in the bridge before staging
  rather than bounced by the daemon. An export with two 1152x648 PNG data URLs is a few MiB.
- The daemon kills an idle or disabled service with SIGKILL, which skips the upstream's exit hook.
  Its Godot worker exits when its TCP peer goes away, but a temporary mirror under
  `$TMPDIR/dsh-godot-design-*` may be left for the upstream's own watcher to remove next time.
- The frame does not know the host's theme; the view paints its light palette.
## Asset Viewer 3D (fifth bundled plugin, 2026-09-04)

`plugins/asset-viewer-3d/` is an `editor` contribution with no service and no permissions: a sidebar
of the session workspace's `.glb` / `.gltf` files and a three.js viewport that draws the selected
one (orbit, grid, axes, a mesh summary; light and dark follow the host). `manifest.json`,
`contract.ts` (the five `viewer.*` methods, the limits, the payload shapes, and the pure glTF
helpers both sides share), `browser.ts` (the frame, on the shared `plugins/frame-runtime` bridge,
with three.js inlined by the build). The daemon only embeds the manifest
(`crates/cadred/src/plugins.rs`); no `plugin.call` is ever sent.

- **Host side.** `plugins/assetViewerBridge.ts`, registered by `installPluginHost` beside Asset
  Studio's table. `viewer.list` is a breadth-first scan of the session cwd (depth <= 6, <= 5000
  entries, <= 300 models, trimmed to 48 KiB of JSON; never into `node_modules`/`.git`/`target`/
  `dist`/`build`/`.cadre` in any case or a dot-directory; a root that will not list is a readable
  refusal, an empty one is not). `viewer.read` hands over one *model's* bytes as the bridge's
  transferred binary result. `viewer.readResource` hands over one of that model's external buffers
  or images, **only if the model's own document names that `uri`**: the host parses the model it
  read and remembers its references, so a frame cannot read a stray `.png` by inventing one.
  `viewer.theme` is polled; `viewer.rendered` is the frame telling the page a model is on screen.
  It reads through the same per-machine filesystem seam the Explorer reads through -- `main.tsx` now
  builds that factory once and hands it to both `services.setWorkbenchFileSystems` and the plugin
  host -- and the session cwd comes from `pluginSessionWorkspace`.
- **Paths and fencing.** Paths cross the bridge relative to the workspace root; the host joins them
  onto the root, normalises, and refuses anything that climbs out, names a drive, or is the root
  itself. Reads are also refused by extension (models; `.bin`/`.png`/`.jpg`/`.jpeg`/`.webp` for
  resources) and `stat` first, refusing a file over the bridge's 32 MiB binary ceiling before a byte
  is pulled. The daemon's own grant check (`crates/cadred/src/fs.rs`) remains the boundary; a
  symlink inside the workspace is the workspace's business, as it is for the Explorer.
- **Refusals the reader sees** (`tooLarge`, `noWorkspace`, `unreadable`) travel as an ordinary
  `{ error }` result: the bridge collapses a thrown handler to one generic string on purpose, so a
  message meant for a person cannot be a throw.
- **No fetch, ever.** The frame can fetch nothing (`connect-src` has no `blob:`). External buffers
  and images arrive over the bridge and reach GLTFLoader as `data:` URLs through
  `LoadingManager.setURLModifier`, which refuses any URL it was not handed. An image *embedded* in
  a buffer becomes a `blob:` the loader mints itself -- and GLTFLoader would read it with
  `ImageBitmapLoader` (a `fetch`) wherever `createImageBitmap` exists, so the frame deletes that
  global and the loader falls back to `TextureLoader` (an `<img>`, which `img-src blob:` allows).
  GLB is the fast path (`parse(arrayBuffer)`); Draco / Basis / meshopt need a fetchable decoder and
  are refused by name from `extensionsRequired`. One model may reference at most 64 files and
  128 MiB in total; a load the reader clicked away from is abandoned at its next await.
- **Rendering** is on demand (camera, resize, theme and model changes request one frame), disposal
  covers geometries, materials, textures, skeletons, the PMREM target and the helpers, and a runner
  without WebGL gets `data-viewer-gl="unavailable"` with the file list still working.
- **Build.** A third entry in `plugin-frames.json`; the frame is one inline script of ~650 KB
  (`bundle-budget.mjs` raised accordingly). `csp.spec.ts` asserts four inline-script hashes now.
  Scenarios `buddy-asset-viewer-3d` and `buddy-asset-viewer-3d-open` over generated, textured cube
  models (`scenarios/assetViewerFixture.ts`: a GLB with its PNG embedded, a `.gltf` with external
  `.bin` and `.png`); the harness waits on `viewer.rendered`. Unit `plugins/assetViewerBridge.test.ts`,
  `scenarios/assetViewerFixture.test.ts`, the wiring case in `hostInstall.test.ts`; e2e
  `plugin-asset-viewer.spec.ts`.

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
