# Automatic spending validation

This companion to message funding adds a separate Settings-only local owner decision. It starts off, has no total coin ceiling after explicit review, binds the exact account/environment/current native login and preserves real balance checks, account holds, native workspace/build custody and tool approvals. OAuth and protected workspaces are excluded. All generation/billing tests use fake servers; no production registration, paid generation or account mutation was performed.

## Completed checks

- Focused mocked UI: **48 passed in four files**. The final narrow run used a temporary Vite config preserving the normal test setup and omitting global setup because these four files use mocked host calls and no native daemon. It did not reuse an older daemon as evidence of the changed native code.
- Manifest schema boundaries: **15 assertions passed**, including eight-row page offsets, original funding descriptors and rejection of a host-only original-request marker in model input.
- Native focused first pass: automatic filter **28 passed**, generation/runtime **45 passed**, input controller **18 passed**. The automatic filter includes 25 new feature regressions and three pre-existing tests with matching names. Initial compilation caught a missing test helper; after adding it, all three focused groups passed.
- Three native mutations each made a targeted regression fail: removed policy revision comparison, removed automatic selection for paused prerequisite reads, and removed the eight-row history bound. The restored automatic (28), generation/runtime (45) and input-controller (18) groups all passed.
- Native workspace all-target/all-feature Clippy and formatting: exit 0.
- Tauri: **153 passed**; all-target/all-feature Clippy and formatting: exit 0.
- Full TypeScript ESLint: exit 0.
- Client typecheck and documentation links: exit 0.
- Real Postgres Go suite: exit 0, with `DATABASE_URL` set and uncached tests. Object-store round trips remain opt-in and are not claimed.
- Go formatting and staticcheck: exit 0.
- All non-client TypeScript packages, protocol Go conformance and plugin test scripts: **35 groups passed**. The protocol suite passed all 594 cases in its normal thread pool; a forced fork pool used during resource limiting ran out of default stack in its intentionally deep schema case. Other packages used one fork. An initial min/max worker conflict was corrected before any tests collected.
- Deliberately replacing the complete unlimited financial review with the generic truncated preview made its regression fail. Restoring the renderer passed the focused suite.
- Independent source review: Claude timed out; fresh Codex source-only fallback. All five findings were checked against the source and repaired. The final repair review reported no visible defects in the supplied excerpts. See [triage](./triage.md).
- Production client typecheck, all plugin package builds and the client Vite build: exit 0.
- Full client: **8,468 passed / 33 skipped across 583 files**, using the immutable CLI below; native JavaScript helpers: **11 passed**.
- Five new Chromium cases passed, including real Asset Library iframe original-funding refund and nine-request history pagination. Light/dark financial disclosures and the settled 430-pixel cancellation view were captured and inspected. No horizontal overflow or unintended confirmation was observed.
- Removing the plugin's retained funding descriptor made the real iframe refund regression fail on the missing refunded receipt. Source and packaged frame were restored; all five focused cases passed again.
- Full Chromium: **1,198 passed / 5 skipped**, four workers, no retries, 12.2 minutes. The strengthened final cancellation assertions also passed all five focused cases.
- Isolated timing, after other build/browser lanes became idle: **1 passed**, 10.6 ms per title frame against a 30 ms ceiling, 22.1 seconds overall.
- Final evidence/test repair review: fresh Codex source-only, no visible defects in the supplied artifacts. The prior cancellation assertion finding was fixed; the previously omitted build/helper/hash outputs supported the disputed claims. The reviewer did not run the tests or independently authenticate logs.

The first broad native run reported **5,595 passed / 53 ignored**, with one existing build deadline test failing in fixture `git init -b main` before behavior, without stderr. All automatic feature regressions passed. The first log is retained; the isolated fixture case passed (1/1), then the full two-test-thread workspace rerun passed **5,596 tests / 53 ignored across 173 groups**, with the real Go relay. The initial failure cause remains unproven.

## Revision boundary

Implementation commit: `49b70e4a2bc6c75a414cccda880abb158223ee5b`; plugin pin: `81f61fc1f32952caa46f2b7d06bfad64276d01f3`. The immutable CLI reports `cadre 0.2.25 (commit 49b70e4a2, protocol 0.1.1, macos native)`, SHA256 `5975f8903a281e5a88a83eb739964625cd03146eafdba1574b37e4791e661d92`; all 609 native source hashes match. These implementation revisions remain fixed through client/browser validation. The final evidence/test commit adds the settled cancellation screenshot assertion and these results; it does not change executable source. No planned validation remains pending. The full Chromium run preceded the final explicit Settings-visible assertion; the final focused rerun passed afterward. Executable source did not change between these runs.

## Corrected test orchestration

A focused UI rerun initially omitted the daemon override and entered global setup, starting a native rebuild in an unintended local target. That own build was stopped and its regenerable target removed. A retry with package reuse found incomplete plugin packages and began rebuilding those; it was stopped as well. The final narrow mocked UI run omitted global setup explicitly and passed. Neither interrupted invocation is counted as validation of the native or packaged plugin changes.

Initial browser captures exposed this checkout's dependency-overlay paths outside Vite's allowed filesystem, including fonts and Monaco assets. A task-only config preserves the repository config and additionally allows the real dependency root; the final focused/browser evidence uses that config. Its first `.ts` wrapper was loaded as CommonJS before collection; using `.mts` corrected the harness. The cancellation capture originally occurred during the dialog exit animation. Waiting for zero dialogs then failed because Settings itself remains a dialog; the corrected assertion checks the review is absent, identifies the visible Settings dialog by its automatic-spending controls and waits for exactly that one dialog. The failed logs are retained. These harness corrections change no product behavior.
