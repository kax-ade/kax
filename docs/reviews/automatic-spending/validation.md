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

The first broad native run reported **5,595 passed / 53 ignored**, with one existing build deadline test failing in fixture `git init -b main` before behavior, without stderr. All automatic feature regressions passed. The first log is retained; the isolated fixture case passed (1/1), then the full two-test-thread workspace rerun passed **5,596 tests / 53 ignored across 173 groups**, with the real Go relay. The initial failure cause remains unproven.

## Pending checks

The final implementation-stamped CLI will be rebuilt after the implementation commit. Production build, the full client suite, Chromium and isolated timing await the browser/client lease and are not yet claimed.

## Corrected test orchestration

A focused UI rerun initially omitted the daemon override and entered global setup, starting a native rebuild in an unintended local target. That own build was stopped and its regenerable target removed. A retry with package reuse found incomplete plugin packages and began rebuilding those; it was stopped as well. The final narrow mocked UI run omitted global setup explicitly and passed. Neither interrupted invocation is counted as validation of the native or packaged plugin changes.
