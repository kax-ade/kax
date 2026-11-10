# Fixed Blender tools — review and validation

This is a partial G27 implementation, stacked on G26. Fixed simplify/repair/fit operations extend the existing 3D Asset Studio, scene daemon service and checked Game Design import. G09 remains deferred. Blender runs with the owner's operating-system access, without a memory or network sandbox. OAuth, installation, arbitrary scripts, agent tools, `.blend` round trips, rigged processing and automatic thing/version binding are excluded.

## Independent review

The author reviewed the native process/snapshot/custody code, host bridge and panel before requesting an independent pass. Claude's inline review timed out after 80 seconds, so fresh Codex CLI sessions reviewed the native and UI artifacts inline. Those reviewers could assess only supplied text; they ran no tests and inspected no other callers.

All five independent findings were confirmed against source and fixed:

1. Selecting another model could re-enable a pending import and lose its receipt. Import identity now survives selection independently of view tickets. Completion retains the imported asset path even when navigation is stale; a separate action opens it.
2. Blender's Decimate modifier cannot apply to shared mesh data. The fixed helper copies shared data before any operation. The real fixture deliberately has two nodes sharing one mesh.
3. Static morph targets passed the initial input gate although the tools did not preserve them. Both the native validator and fixed Python helper now refuse morph targets explicitly.
4. Tab cleanup while the final checked import was committing could hide the completed asset receipt. The host now preserves the committed path/version and performs no later service call after cancellation. This complements the panel's independent receipt identity across selection changes.
5. The corrected static browser fixture still reported fake rig joints after importing its cube output. Both the source and imported static model now report zero joints; the browser verifies that on both sides of import.

The author also found that successful imports could strand their native private-result slot until expiry, filling the eight-result quota after repeated imports. Current successful imports best-effort release their private copy; cleanup failure cannot lose the committed receipt. A fresh inline correction review found no additional concrete defect in these supplied corrections. No finding was silently dropped.

## Verification boundaries

The browser scenario uses the actual packaged PBR frame and host confirmation with an explicit service double. It establishes UI, consent, report and separate-import behavior. It does not establish browser-to-real-daemon-to-Blender integration.
The author corrected an initial fixture that reused animated model output: the Blender scenario now explicitly selects a static crate, uses repair, and imports a separate static cube. The service double refuses another source/operation; the independent fixture review caught the remaining static-inspection metadata issue listed above.

The plugin's explicit real contract test generates original single-mesh, shared-mesh and morph fixtures. It exercised official Blender 4.5.3 LTS for macOS arm64 from a read-only temporary mount, with the download's official SHA-256 verified (`73ea841053b55404bb3a71a9a22366f1f8821787fe5c899f8b55a7fff929d01b`). Six operations succeeded and three morph operations were refused. Simplification reduced 960 to 499 triangles and the shared fixture from 1,920 to 498; fit produced 1.5-metre grounded bounds. Input hashes remained unchanged. No provider, charged generation or publication call was made.

Reproduce the real helper check explicitly with `python3 plugins/3d-previewer/test-blender-tools.py /absolute/path/to/Blender`. It fails without an executable argument rather than silently skipping. Rust fake-executable tests separately cover flags, environment, private snapshots, output limits and cancellation. The final native and broad-suite results are recorded below after verification.

The explicit Rust test `scene_assets::tests::real_blender_executes_a_fixed_job_through_the_scene_router` also passed against the real shared-mesh fixture. It used the actual scene router, filesystem authorizer, selected executable/version probe, staged helper, private job and paged native result. It verified 1.5-metre grounded bounds, unchanged source hash, complete returned digest and size, foreign-tab refusal and disabled-generation refusal. Run it explicitly with `CADRE_TEST_BLENDER=/absolute/path/to/Blender CADRE_TEST_BLENDER_GLB=/absolute/path/to/static.glb cargo test -p cadred --lib real_blender_executes -- --ignored --nocapture` from `crates/`. Its normal ignore is explicit external-runtime coverage, not a claim of an installed runtime on CI.

The first native checks exposed test-fixture assumptions about macOS `/var` canonical spelling and Apple's Python launcher adding SDK/locale variables. Fixtures now use canonical authorized paths and account for launcher-added variables. All eight ordinary new native cases passed after those corrections. Removing the morph-input and local-owner guards made the corresponding two tests fail, then restoring them returned all eight to green. The explicit real-runtime test initially refused the fixture outside `assets/`, correctly; it passed after moving the test fixture into its permitted asset directory.

The full Rust workspace run with the real Go relay completed 5,219 passing tests, 51 explicit ignores and one failure: the source convention check required an explicit Windows console flag at the new process site. The process now sets `CREATE_NO_WINDOW` on Windows; both cases in the affected source-check file, all eight new native cases and the explicit real-Blender router case passed after correction. A fresh independent inline review found no defect in the correction. The initial workspace run is reported with that failure; it is not represented as a clean rerun of the full workspace.

Uncached Go tests passed against the dedicated local Postgres database (26 tested packages). Full ESLint, Go lint, environment-gate checks and both Rust format checks passed before the final host corrections; final checks below supersede these where affected.

## Final local checks

- `pnpm test`: all 35 tested projects passed, including 8,232 client cases (32 explicit skips) and the uncached real-Postgres Go suites. A separate uncached Go run passed all 26 tested packages.
- All-project TypeScript checks, full ESLint, Go lint, environment gates, frozen lockfile validation, documentation links and both Rust format checks passed. Workspace and Tauri all-target/all-feature Clippy passed after the native corrections.
- Production client and all 27 plugin packages built. Final client TypeScript and Vite builds passed after correcting the static browser fixture.
- Nine host bridge cases and 21 panel/model-action/viewer cases passed. Eight JS/helper guard mutations failed as intended before restoration; combined with the two native guard mutations, ten independent regressions were falsified and restored to green.
- Six focused browser cases passed: Blender tools, G26 model actions and four scene-asset cases. The normal screenshot generator captured the model-actions scenario successfully; the final Blender browser case passed again after capturing its report and explicit import controls.
- Both captured views were inspected: [Blender report and separate import](blender-reviewed.png) and [normal model-actions scenario](buddy-model-actions.png).

The full browser suite completed cleanly: **1,143 passed, five explicit skips, zero failures in 12.5 minutes**, using four Chromium workers and the exact final CLI. The roster timing project passed at 10.7 ms per title frame. No frontend or plugin bundle was changed during the run. Native compilation was briefly paused to prevent disk exhaustion; it resumed after Playwright released its temporary traces.
