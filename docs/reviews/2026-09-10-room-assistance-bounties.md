# Room assistance bounty review

This updates PR #672 alongside Zero PR #984. Keep both unmerged. Production is excluded.

The implementer reviewed the final behavior first, then Claude CLI independently reviewed an inline full diff and an incremental diff without filesystem/test access. A fresh Codex context checked all findings against complete source and calling paths. The following records every item; it distinguishes observed defects from hypotheses caused by omitted context.

## Full Claude review

| # | Finding | Triage |
| --- | --- | --- |
| 1 | Download directory traversal | Rejected: `download::new_target` calls `project::safe`, rejecting dot, dot-dot, backslashes and unsafe components before mapping persistence. |
| 2 | Missing generation checks | Rejected: `answer` checks on entry, games listing and presentation check after network awaits. Unchanged status/logout behavior is not a new missing entry guard. |
| 3 | Repeated message auth causes deadlock | Rejected as a defect: there is extra serialized network work, but the auth lock prevents account changes during a protected operation. No auth-to-directory reverse wait or alleged upload token-refresh path exists. |
| 4 | Shared daemon method table allows cross-contribution escalation | Rejected: browser bridge registration binds plugin/contribution/method and verifies identity. Direct IPC remains local Owner and filesystem authorized, and helper uploads cannot publish. Additional partitioning is defense-in-depth, not demonstrated privilege gain. |
| 5 | Lost local mapping prevents recovery | Confirmed and fixed. Persist mapping before worker start and remove it on failed start. Explicit `help.forget` deletes only that mapping after excluding active tasks and pending upload/writeback receipts. Local files and sync history remain. Missing paths/grants or a missing/mismatched initial sync record produce a dedicated recoverable UI state. |
| 6 | isLocal checks only contribution ID | Rejected: this callback is reachable through the Gear Zero plugin's registered bridge; another plugin cannot enter it by reusing a contribution name. |
| 7 | Short attachment chunk can truncate a file | Rejected for normal chunks: Zero slices a complete stored file into exact 4 MiB pieces; a short chunk is EOF. The 5.59 MB encoded piece uses the 32 MiB binary bridge. **Confirmed separate boundary error:** a final short block could bypass 128 MiB. Both daemon and UI now check offset plus actual bytes before returning/saving. |
| 8 | Missing cursor duplicates messages | Rejected: the server always returns a numeric cursor; empty pages retain `after`, and sequence filtering is strictly greater than it. |
| 9 | Legacy request lacks createdAt | Rejected as a production defect: `result` always serializes creation time, including free legacy requests. The incomplete unit fixture was filled in. |
| 10 | Persisted help ID permits query injection | Rejected: `start_download` validates the ID and requires returned helper binding to equal that exact validated value before saving. |
| 11 | Reopening duplicates an existing project | Rejected: `addFolder` returns `already` for an existing local project without the reject-confirmation path. |
| 12 | Home suppression creates blank layout | Rejected: only a context with a plugin editor suppresses Home; that editor or its lifecycle placeholder remains. |
| 13 | Active-context roster diverges | Rejected: materialization exposes `context.machines` as current machines, and `setMachinePlugins` updates through `patchContext`. Target-machine availability is intentional. |
| 14 | Saving import receipt before writeback permits premature completion | Rejected: receipt preservation enables recovery after successful cloud upload; completion separately checks ready state, no active/recovery work, matching source tree, account and request. Zero checks the ready import/current version too. |
| 15 | Revoked/free copy misleads | Confirmed and fixed: generic revoked label is “协助已结束”; free cards and claim instructions explicitly promise no reward. An additional confirmation dialog for shared summary is a product choice, not a discovered defect. |
| 16 | Avatar visibility test does not prove loading | Confirmed test gap and fixed with `naturalWidth > 0`. Alleged CSP defect rejected: production allows data images, inherited by the iframe. Type-only dependencies are not evidence of runtime bundle bloat. |
| 17 | Unrelated changes/type imports broken | Rejected against actual source: Controller is imported; restore test deliberately constructs a retained old anchor; iframe sandbox grants declared downloads. Existing PR machine-entry plumbing is required for room assistance without an open project. |

## Incremental Claude review

| # | Finding | Triage |
| --- | --- | --- |
| 1 | Lowercase remote error mappings cannot match | Rejected: HTTP conversion preserves Zero's lowercase codes; daemon-local uppercase codes coexist. |
| 2 | Account binding can be undefined | Rejected: account is a local const established by awaited status and an early null guard. |
| 3 | Profile open needs arbitrary-URL protection | Rejected: authenticated request detail, validated requester ID, fixed allowed server, explicit user click and non-shell open already establish this boundary. |
| 4 | Avatar generation is unbounded raster work | Rejected: server caps list at 100; generator creates SVG strings, not raster images. No measured performance failure was supplied. |
| 5 | Claim fixture forces a hidden button | Confirmed fixture weakness and fixed: open non-self row, visible/enabled assertions, then click and verify Chinese error. |
| 6 | Cards lack separate settlement labels | Rejected as a defect: card shows original bounty plus terminal request state; detail shows held/paid/refunded. No claim that terminal value remains claimable. |
| 7 | My-assistance should be newest first | Rejected: both server and client implement the accepted bounty-descending/FIFO rule. |
| 8 | Shared busy-copy assertion is unsafe | Rejected: referenced constant exists and matches the waiting state. |
| 9 | Excerpts/time formatting can collide with tests | Rejected: ellipsis/timezone are display choices; E2E matches identity/game/room/bounty, not a colliding date. |

## Follow-up recovery review

A fresh-context review found two additional confirmed crash windows, both fixed and exercised: inspect the actual operation `apply.json` instead of relying only on cached recovery flags; treat a mapping with no matching persisted sync state as resettable local unavailability. Keep the daemon-backed linked-workspace test macOS-only because production helper calls are macOS-only. A final follow-up checked the narrowly scoped Preview URL allowlist and per-server token isolation.

The new PR Preview setting accepts only HTTPS tagged revisions of the observed Gear Zero Preview service `gear-zero-frontend-preview-pdmzyriria-an.a.run.app`. It does not accept arbitrary Cloud Run hosts, credentials, paths or query strings. Tokens/state stay keyed by the full server URL. This enables the requested isolated two-account integration without changing Staging/Production settings.

## Validation

- Full Rust workspace and TS/Go suites, typecheck, plugin tests and the assistance GUI scenario are run for this update; exact outcomes are recorded on the PR.
- The earlier broad desktop E2E run had 474 passes, 25 failures and 2 skips under memory pressure. Retrying those failures with two workers passed 22; the remaining three are unchanged macOS keyboard tests (`Shift+F10`, `Control+\\`, `Control+Z`). This is not reported as an all-green desktop E2E suite.
- New helper scenario screenshots cover desktop and narrow layouts, actual generated avatar loading, source import gating and completion settlement. Mock scenarios are separate from live two-account Preview evidence.

## CI follow-up

At `f6fb7332`, full remote Playwright, Linux Rust, real relay conformance, database-backed Go, service images and generated context passed. Node setup failed before any build/test: pnpm installation reported success, then setup-node could not find its executable. The pinned pnpm action deletes its destination before reinstalling; parallel self-hosted jobs shared `~/setup-pnpm`. Isolate all four uses in CI/installer by runner temporary directory plus run ID, attempt and job ID. An independent source review confirmed the action mechanism and expression context; the observed race explanation remains subject to rerun evidence. Actionlint found no new issue after accounting for the existing custom `build` runner label and an existing SC2086 warning. The previously noisy local transcript performance file passed both cases on isolated rerun.
