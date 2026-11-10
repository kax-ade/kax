# G23 supported Toolbox slice — review and evidence

This implements the supported draft/snapshot portion of G23, **not all G23**. Existing studios own generation execution, readiness, live quotes, spending consent and actual job history. Deferred: provider runner/orchestration, automatic output callbacks, direct G24 subscription execution, model/video/audio generation, global shelves and shelf deletion UI. G24's explicit local placement can later be selected for ordinary inspect/record; no duplicate engine is added.

## Independent review and triage

Self-review preceded independent review. Claude was attempted with inline artifacts and tools disabled; it timed out after 100 seconds without a result. Two fresh Codex CLI sessions reviewed inline source, dependency context and tests without commands/filesystem access. Their scope was limited to supplied text; no external review ran tests.

First pass, four confirmed findings, all fixed and regression-tested:

- Falsy `retryOf`, `parent`, `requestId` could be persisted and rejected on the next index read. Nullable lineage values are now validated explicitly before searches/writes.
- Import could substitute a locally altered snapshot/index under a previously reviewed result ID. Import now checks the exact displayed index version before writing or attaching.
- Paging and automatic refresh could follow an unconfirmed pending folder edit and discard the loaded game's forms. Refresh/paging now use the loaded game; only confirmed Load uses the pending folder.
- Request and parent selections from different pages could not coexist. A separate bounded, index-checked choices method exposes all saved lineage IDs independently of shelf paging.

Follow-up pass, three findings:

- **Confirmed:** first-result empty-parent validation still depended on a `find` predicate running. Validation now occurs before iteration; the regression starts with an empty shelf.
- **Rejected with source evidence:** Unicode thing IDs were said to exceed the 64 KiB response budget. `CatalogueStore.source` calls `validRow` and `id`, whose regex is `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$`. Those IDs are ASCII. The worst-case response test preserves max ASCII IDs and uses long Unicode paths/names/prompts and manifest labels. Summaries normalize cut Unicode boundaries; malformed UTF-16 cannot enter new Toolbox metadata. Existing source names with malformed surrogates are normalized in preview labels and covered by the response-budget test.
- **Confirmed:** refresh failure after a late file conflict could hide a returned recovery path. The operation's path/outcome is now displayed before refresh and remains visible beside a refresh error. Tests cover snapshot and import paths with a failed subsequent read.

Follow-up explicitly found reviewed-index CAS, loaded-game refresh/paging, and independent cross-page choices sound in supplied text. No user decisions were needed for these fixes.

Self-review additionally addressed source/target operation kind compatibility, malformed Unicode, zero-byte result index corruption, long default names, external-sidecar models, retained snapshots on late index conflicts and response-size limits.

## Validation

- **110** Game Design Node tests passed, **23 new** across backend, DOM and actual service IPC. No skips. Includes exact immutable bytes, fresh-service persistence, readonly daemon authority, source/index/thing CAS, game identity, Final exclusion/acknowledgement, link confinement, malformed ancestry, empty-shelf lineage, request/result bounds, recovery paths, operation kind checks, worst-case 64 KiB responses, paging and cross-page choices.
- **11** host bridge tests passed (six existing catalogue, five Toolbox). Live bound roster, disabled/unknown states, exact original identity, unsent composer append, readonly/foreign scopes, viewer/workspace/plugin changes and cleanup after await, malformed/oversized response rejection.
- **20** plugin build/lock/race packaging tests passed. Actual Game Design package built with all three frames and Toolbox service module. Its packaged child service passed **four actual IPC cases**.
- **Two real Chrome workflows** passed against the **built package frame**, product host and an explicitly named deterministic daemon-file scenario stand-in: discovery/request/retry/original-chat handoff without generation; result versions/reload/reference identity/Final confirmation/stale things rejection/import. These are not full native daemon e2e. Screenshot [preview.png](./preview.png) inspected; no real or paid generation calls.
- Full client TypeScript check, targeted ESLint, `git diff --check`, and repository doc-link check passed. No Rust/native changes. Full workspace Rust/Go/TS/Playwright suites and broad lints were not run for this slice; targeted evidence is stated above.
- **15 intentional mutations went red and were restored:** readonly bypass; record index CAS; snapshot-byte substitution; Final request exclusion; input fingerprint; thing CAS; host scope-after-await; falsy lineage; reviewed import CAS; loaded-game refresh; cross-page choices; bounded summary; first-result invalid parent; recovery notice ordering; malformed Unicode. Positive tests passed after restoration.

The core draft is stacked on G25 core #1616, and the plugin draft on G25 plugin #46. The core pins the plugin draft's exact commit. No merges or auto-merge; tracker updates belong to the parent task.
