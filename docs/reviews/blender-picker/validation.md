# Blender native chooser validation

The core change stacks on #1664 at `68040724ff4bbae4101b12ebeda42571602fea3c`; plugin 3D Asset Studio 0.7.0 stacks on #82 at `3168a9896fe342d614b4890f27243255df059503`. The plugin head is `dd1c23ea074e3a86f8a72b19b336da003aee9dff`.

## Behavior and review

The fixed macOS dialog returns a path only. The actual host handler requires the original local machine/context/workspace and live write access before and after selection, latches intervening context/permission loss through the synchronous store subscription, and drops results on tab disposal. Other hosts retain manual entry. Selecting does not call a daemon or run/remember a program; the existing separately confirmed check remains authoritative. No general dialog ACL was added.

Self-review preceded fresh independent inline Codex design, code, repair and final wiring reviews, using the documented fallback after contemporaneous Claude review timed out. Both code findings were confirmed: access-loss/return could disclose a late path, and opening the controls before bridge initialization could leave the picker disabled. Regressions failed before the repairs; 50 host tests and 69 plugin tests pass after them. Three additional mutation checks failed as expected when removing late custody, bundle conversion or displayed-path assignment. No finding was silently dropped. [Review triage](./review.md).

## Checks completed

Native real-relay workspace: **5,256 passed, 53 ignored, zero failures**, 171 targets, 330.52 seconds. Workspace clippy with every target/feature and rustfmt passed. Tauri **143 passed**, all-target/all-feature clippy and rustfmt passed. No physical native dialog was selected by automation; the Rust command is compiled and the real host handler is exercised with a clearly injected dialog double.

Full client: **8,276 passed, 32 skipped**, 569 files. Final client types, production build and plugin frames passed. Shipped-CSP production focused Chromium: **11 passed**, including choosing without execution/remembering, cancellation, separate confirmation, remembered choice preservation and both 1280/1920 layouts. All four final [production captures](./production-captures/sha256.json) were inspected and preserved before source scenarios could overwrite them. These screenshots show the product controls, not a physical OS dialog.

Actual-Postgres Go suite and Go lint passed. Every nonclient TS/package suite passed except the unchanged protocol parser overflow (**593 passed, one Node22 recursion failure** on this exact branch; separate #1659 was externally merged). Nonclient typechecks, root ESLint and documentation links passed. The helper initially over-broadened UI Studio's declared test script into integration tests without GODOT_BIN; the canonical declared `tests/unit tests/ui` run passed **137, one skipped**. That initial over-broad failure remains recorded, not counted green. Initial local runner setup/test expectation errors were corrected before assertions of success.

The first fresh CLI build encountered stale shared-target protocol artifacts from a different worktree baseline (missing ProjectInspect types and incompatible MachinePluginState). Narrowly clearing only cadre-protocol artifacts and rebuilding succeeded without a source change. The new immutable CLI is `cadre 0.2.25 (commit 68040724f, protocol 0.1.1, macos native)`, SHA256 `a1e9cee30223d41ae1548896bea0539e9ddb690bcef85ba92dee08c6fffa68fc`. [603 exact daemon/CLI inputs](./native-source-manifest.json) match the discovery baseline. Tauri's changed shell is checked separately above. Earlier full-client/production tests used the previous immutable discovery CLI with the same daemon inputs; the canonical source browser run uses the freshly rebuilt CLI. Later frontend/evidence commits do not imply a different CLI build stamp.

## Pending checks and limits

The canonical source Chromium suite is running with four workers, zero retries, current plugin sources and the freshly rebuilt immutable CLI. Its separate timing project will run in isolation afterward; neither is claimed complete here.

This is the native chooser slice. It supplies no Blender installer/download, per-save chat cards, make-from-text or additional model formats. G09 is deferred and OAuth excluded. No PR merge, auto-merge, registry publication, paid/provider/account writes or change to the shared desktop/daemon pair.
