# Godot Play

Godot Play runs a local Godot project inside a Cadre editor tab. The TypeScript
package lives in `plugins/godot-play` and is mirrored from the separate
`gear-cadre-plugin/godot-play` source directory. Node is needed to build the
frontend, but there is no Node service to install or run.

Enable **Godot Play** in the local machine's plugin store, select the project in the
sidebar, then choose **Open Godot Play** under **Plugins**. No conversation is required.
The existing session plugin menu also works. **选择目录…** opens the standard local
folder picker and opens Godot Play for that directory, including projects outside
the current workspace and nested Git subdirectories. Cancel keeps the current tab;
stop a running game before choosing another directory. Select a Godot project and scene, and choose **运行**.
**项目主场景** uses the project's own main-scene setting. **重启** stops the old process before starting a
new run. The output drawer contains import and game stdout/stderr.
When a project declares `data/values.json` (or `public/data/values.json`), the
**游戏数值** drawer shows bounded, read-only tuning groups and marks values that
take effect on a restart. Cadre reads primitive metadata only; it does not
execute project code or modify the file.

## Supported environment

- macOS desktop, a direct connection to its own daemon, and an owner-authorized
  project or session workspace. Browser and relay connections cannot launch a game.
- Godot 4.7 editor binary. Set `godotPath` in plugin settings when the usual
  installation locations or `PATH` do not find it. Both an executable path and
  a `Godot.app` path are accepted.
- One game window per tab. A hidden tab releases input and hides the native view;
  its game keeps running. Menus and dialogs temporarily hide the native view.
- **Option+Esc** releases mouse capture and returns focus to the workbench.

The plugin does not change game scripts, `project.godot`, or values files. Godot performs its
normal resource import and may update `.godot` and the game's own save data.
There is no Web export, remote streaming, multi-window support, or debugger UI.

The macOS host uses the same `CAContext`/`CALayerHost` sharing mechanism as Godot's
embedded Game view. This is a version-specific native integration: the wire codec
is pinned to official Godot 4.7-stable commit
`5b4e0cb0fd279832bbdd69fed5354d4e5ad26f88`. Compatibility/OpenGL 2D and
Metal/Forward+ 3D have been exercised on an Apple Silicon Retina display.
The [pinned macOS display implementation](https://github.com/godotengine/godot/blob/5b4e0cb0fd279832bbdd69fed5354d4e5ad26f88/platform/macos/display_server_macos_embedded.mm)
also supports Vulkan; ANGLE falls back to native OpenGL, and Intel Macs use Vulkan
instead of Metal. Those additional combinations have not been exercised here.
Embedding requires the editor binary, not an exported game template. QuartzCore's
layer-sharing interfaces are private SPI; this integration does not claim Mac App
Store compatibility. Keyboard, mouse buttons, scrolling and capture are supported;
IME composition, custom cursor images, controller and touch forwarding are not
implemented. Some cursor shapes use the closest standard AppKit cursor. Back and
Forward clicks are forwarded; Godot 4.7's embedded mouse mask is eight bits, so
the Forward held-button bit cannot be represented in pointer-motion messages.

## Ownership and lifecycle

`plugin.call` remains the service transport. The frame can list projects/scenes,
start and stop its own run, and poll status/logs. The contract is in the plugin's
`contract.ts`; its README documents the response envelopes.

The daemon resolves every request through the existing session/workspace
authorizer and requires the local owner. Project and scene paths are canonicalized
under the authorized project; directory symlinks are not traversed during
discovery. Each tab has a unique bridge instance, and every native operation is
bound to its daemon-issued `runId`.

The Tauri host reads the local `daemon.lock`, authenticates with its token, and
checks both the daemon nonce and machine identity. Only that connection can
supply a native context. No JavaScript command accepts a native rendering context ID, PID, socket
address, or debugger port. The host clips iframe viewport hints to its real pane
and window bounds.

Input travels in ordered, bounded batches. Pointer motion may be coalesced while
preserving relative deltas; key and button edges are retained. A stalled or
overflowing input channel stops the game. Closing the tab, losing either owning
connection, disabling the plugin, or losing workspace authorization cancels the
run. Polls renew a ten-second lease to reclaim abandoned runs. On macOS the daemon
retains the exited process-group leader until its descendants are cleaned up,
then reaps it, preventing PID reuse during cleanup.

## Reproducing verification

The daemon tests include real filesystem authorization, subprocess lifecycle,
protocol fixtures generated by Godot, input sequencing, import cancellation,
crashes, restarts, disconnects, and lease expiry. The client tests exercise the
real sandboxed frame and trusted-host lifecycle; browser fixtures do not claim
to render a native game.

```sh
cd crates
cargo test -p cadred godot_play --lib --locked
cd ../packages/client/src-tauri
cargo test --bin cadre-desktop --locked
cd ../../..
pnpm --filter @cadre/godot-play-plugin test
pnpm --filter @cadre/client test:e2e
pnpm --filter @cadre/client screenshots
```

`packages/client/src-tauri/examples/godot_embed_probe.rs` and `godot_fixture`
provide an isolated native rendering/input check. Its fixed AppKit event harness
requires the default-off `godot-embed-probe` feature and explicit environment
opt-in. It is not a production remote-input API. Audio evidence checks CoreAudio
and a non-silent mix of a short, quiet tone; it is not a claim of a human hearing
the speaker output.

From `packages/client/src-tauri`, run the official editor binary against either
repository-owned fixture (the 2D project is `examples/godot_fixture_2d`):

```sh
GODOT=/path/to/Godot.app/Contents/MacOS/Godot \
CADRE_GODOT_PROBE_INPUT=1 \
CADRE_GODOT_PROBE_SCREENSHOT=/tmp/cadre-godot-native.png \
cargo run --locked --features godot-embed-probe --example godot_embed_probe -- \
  examples/godot_fixture
```

The fixed AppKit events click the game, hold Right for one second, press A, then
capture the mouse with C and release it with Option+Esc. They also check both
Shift keys held together and released separately, plus Back/Forward button edges.
The game reports `EVIDENCE_AUTOMATED_INPUT PASS` only after receiving keyboard
and pointer input, observing movement, and seeing Right released. The 3D fixture
also reports its CoreAudio mix peak. The screenshot captures only the probe's own
window. This verifies native event forwarding; it is an automated input test.

A focused AppKit regression test uses the same modifier and side-button fixtures,
without starting a game. From `packages/client/src-tauri`:

```sh
clang -fobjc-arc -framework AppKit -framework QuartzCore -framework WebKit \
  src/godot_play/native.m examples/godot_input_edges_test.m \
  -o /tmp/cadre-godot-input-edges
/tmp/cadre-godot-input-edges
```

It checks the released left Shift edge while right Shift remains held, separate
Back/Forward button indices, the Back held-button mask, and conversion from a
nested WebView with a safe-area inset, clipping during window shrink, and cursor
visibility when leaving and reentering a game in hidden mouse mode. It also checks
capture entry, confinement at view boundaries, and that game cursor-shape updates
do not change the cursor over the workbench.

The packaged fixture uses the real production main window, sandboxed plugin
frame, native bridge and standard release daemon. It registers a project and opens
Godot Play from the project sidebar without creating an agent session or using a
scripted vendor adapter. Godot is the official binary.
`examples/godot_packaged_setup.mjs` prepares two copied projects and a separate
state directory under `/private/tmp/cadre-godot-play-evidence/packaged`.
From the repository root:

```sh
pnpm --filter @cadre/client build:sidecar
GODOT=/path/to/Godot.app/Contents/MacOS/Godot \
  node packages/client/src-tauri/examples/godot_packaged_setup.mjs
pnpm --filter @cadre/client tauri build --features godot-embed-probe \
  --config /private/tmp/cadre-godot-play-evidence/packaged/tauri-probe.json \
  --bundles app
CADRE_CONFIG_DIR=/private/tmp/cadre-godot-play-evidence/packaged/state \
CADRE_GODOT_PACKAGED_PROBE=1 CADRE_GODOT_PROBE_INPUT=1 \
  'packages/client/src-tauri/target/release/bundle/macos/Cadre Godot Project Integration.app/Contents/MacOS/cadre-desktop'
```

The fixed packaged steps require all three gates: the opt-in compile feature,
that exact isolated state path, and the `dev.cadre.godot-project-integration` application
identifier. Screenshots and logs stay under the fixture directory. This package
is an engineering test artifact; normal desktop builds omit the feature.

## Packaged verification evidence

The final macOS/Apple Silicon Retina check used official Godot
`4.7.stable.official.5b4e0cb0f`, a release daemon sidecar rebuilt from this source,
and the real packaged Tauri application. The native game is visible beneath the
plugin controls in both scenes:

![3D game inside the Cadre workbench](images/godot-play/3d-running.png)

![2D game inside the Cadre workbench](images/godot-play/2d-running.png)

![Plugin menu with the native layer hidden](images/godot-play/menu-open.png)

One complete run opened the plugin from the project sidebar with no agent
session or fake vendor adapter. Both scenes received keyboard and mouse input,
changed position, released capture with Option+Esc, and reported correct Retina
scale-2 coordinates. Menus hid the native layer. Switching away for 13.210 seconds
and back preserved the same run ID and native context; the run also exercised
window movement and resizing. The same run reported CoreAudio output near -30 dB.
Separate native regression tests cover modifier and side-button edges.

The [machine-readable record](images/godot-play/verification.json) retains the
checks, binary hashes, and limitations. Audio checks establish driver/mixer
output, not human confirmation of speaker playback. A separate default-feature-off
release bundle also built and opened a native window; its binary contained none
of the engineering input-harness markers. These are local development bundles,
without a developer distribution signature or notarization.
