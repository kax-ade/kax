# Tripo membership verification

This stack is tested with local fake auth/API/CDN/Gear Zero servers and browser fixtures. No production Tripo account, provider generation, credits or Gear Zero coins were used.

- Native Tripo focused: 28/28 passed, including restored-credit admission, hostile CDN redirect and bounded journal contention regressions.
- Host/Toolbox/dialog focused: 57/57 passed.
- Tripo plugin view: 6/6 passed, including persistent export-charge uncertainty after original retrieval.
- Full client typecheck, ESLint, Go lint and documentation links passed.
- Actual uncached Go suite passed against the dedicated local Postgres database (not the skip-without-database path).
- All nonclient TS/plugin/protocol-Go packages passed; the new view warning was subsequently rechecked directly.
- Tauri native tests: 153/153 passed; Tauri Clippy and formatting passed.

## Falsification

Removing the native operation lease, privacy/zero-credit admission and exact funding validation produced five expected failed focused regressions. Source was restored. Removing the real Gear Zero service's native Tripo gate produced two expected failed service integration tests. Removing own-ready automatic routing, the adoption charge warning and the separate export charge warning each produced an expected failed test; source was restored and host/view checks passed.

## Recorded intermediate failures

The initial shared Cargo cache reused a protocol/process artifact from another baseline (missing native types/trait methods). Cleaning only those two package artifacts resolved compilation.

An intermediate broad cadred run passed 1,588 cases with 26 ignored and failed 11 existing web-preview build-fixture cases. The same exact binary's isolated full web-preview run then passed 88 with two ignored, including every failed case; a standalone process test also passed. Both outputs are retained. Final workspace results, browser runs, inspected screenshots and exact native binary identity are recorded below after execution.

## Final run and blocked checks

The final real-relay workspace run reached cadred with **1,588 passed, 26 ignored and 12 failed**: the same 11 web-preview cases plus one Tripo refresh failing with recoverable journal-lock contention. The Tripo case passed standalone in the exact final pre-lock-fix binary (0.09 s). The bounded contention fix and focused 28-test regression subsequently compiled and passed; workspace Clippy and formatting also pass.

The workspace then stalled for over two minutes launching its idle-footprint test binary before any harness output. A process sample showed `_dyld_start + 0` and 96 KiB footprint. A bounded follow-up attempt also stalled rustfmt and the cadred build script at startup; those owned processes were terminated and the Cargo lease released. The coordinator independently observed the same macOS code-signature/native-module startup problem. This is evidence of a host execution blocker, not a green test result.

The changed Tripo package, Toolbox frame and loader built successfully, followed by a full production frontend build (13.71 s). All four production browser scenarios passed: exact public prompt review/once-only generation/export/reload/download, narrow manual recovery retaining the original-charge warning, automatic own-credit Toolbox routing/verified shelf copy, and the second exact coin-route exception. The production browser config uses local fixtures and no native setup; it is not evidence for the canonical daemon-backed suite. Inspected the saved completed-GLB, narrow recovery and Toolbox shelf screenshots. Initial browser failures exposed two scenario defects (missing Tripo roster and machine-scoped opening); fixed with the native chat anchors and no authority bypass.

**Not completed:** the canonical client suite and source focused/full/timing browser runs, which require the current immutable CLI and remain queued for the root coordination pass. Focused native 28/28, workspace Clippy, formatting and an immutable current CLI are green. The broad workspace run retains the inherited web-preview/fake-program and host dyld failures described above; they are not attributed to the Tripo change.

These PRs stay draft while the remaining exact-source checks finish; host process startup has recovered. No production provider call, credit spend or merge occurred.
