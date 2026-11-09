# Gear Zero wallet and host-confirmed library purchases

G28 supported slice, stacked on the G30 account/API baseline. No production paid calls or OAuth registration were made. Protected workspaces are excluded.

## Scope and persistence boundary

Server-authoritative coins, prices and latest 20 ledger movements; one host-confirmed exact-price library purchase; separate free create-only local import. No chat/build budgets, allowance topups, coin purchasing, paid-generation admission or refund accounting. Gear Zero owns balances, ownership and refunds.

The daemon binds a 90-second quote to owner/context/view, environment, credential, account, asset fingerprint and price. It rechecks access, account, price, balance, expiry and lifecycle before submission. Plugin frames cannot invoke the reserved native quote/confirm names through generic forwarding. Purchase confirmation uses the gesture effect and always asks, including under bypass or standing consent.

Before POST, Cadre exclusively creates and flushes an immutable intent and its directory; Unix also flushes the state-directory entry. Any uncertain outcome, including restart, blocks another POST for the same origin/account/asset. Server-owned zero price reconciles ownership and allows separate import. Permission or expiry changes during storage send no POST but retain the intent conservatively. The journal permanently retains at most 256 intents across accounts/environments; this is a deliberate fail-closed MVP limit. There is no retirement or cleanup UI. Windows uses file sync without Unix directory fsync.

## Review and triage

Implementer self-review found and fixed generic forwarding of initial purchase RPC names, cancellation errors being redacted to unhelpful generic text, and purchase consent inheriting URL-opening copy. RPCs now use the reserved host namespace; cancellation uses a structured safe envelope; purchase-specific closed copy identifies cost, asset, account and origin and denies future spending authority.

Claude CLI inline review was attempted with no tools and timed out after 50 seconds. A fresh ephemeral Codex CLI session then reviewed the complete inline artifact, including unchanged reserved-name dispatch context; it ran no tests and read no files. Three findings were confirmed against source:

1. First-use intent-directory creation lacked parent-directory fsync. Fixed by syncing the state directory after the file and intent directory.
2. Quote expiry could pass during blocking intent persistence. Fixed by rechecking lifecycle, credential and expiry after persistence and immediately before POST; a retained intent blocks retry conservatively.
3. User guide claimed expanding the wallet refreshed it. Corrected to describe last-read inspection, explicit Refresh wallet and focus refresh.

A second fresh Codex session reviewed the wallet/purchase fixes, wallet UI and corrected wording. It found the permanent 256-intent cap. The behavior is confirmed and documented; automatic retirement is rejected for this slice because retaining a marker preserves the unconditional no-replay guarantee even if server ownership later regresses. The cap remains a real operational limitation, not a claim of unbounded purchase support. No other findings were returned in that follow-up. A final fresh Codex delta review covered propagating directory-entry read errors and the permanent-cap regression; it returned no findings.

## Verification

- Host purchase helper, confirmation dialog and actual generic bridge: 130 passed.
- Removing the reserved namespace made the bridge regression fail; ignoring denial made cancellation coverage fail. Restored code passed all 130.
- Real-browser library/account/purchase coverage: 17 passed, including light/dark purchase then separate import, denial, uncertain outcome with no second submit, stale wallet and existing library behavior. Final light/dark purchase and wallet screenshots were visually inspected.
- Client production build, TypeScript, ESLint, Go lint and documentation links passed.
- Full non-client package suites passed; Go tests used a dedicated real PostgreSQL database. S3 round trips were not opted in.
- Focused native Gear Zero coverage: 172 passed, 20 ignored. Price-check, durable-replay and permanent-cap mutations each made the targeted regression fail; restored focused coverage passed again.
- Full Rust workspace: 5,212 passed, 0 failed, 50 ignored, with the real locally built Go relay configured and no live-relay skip. A cached protocol artifact from another worktree initially caused a schema compile mismatch; forcing the local dependency to rebuild resolved it without a source change.
- Workspace and Tauri all-target/all-feature Clippy passed with warnings denied; both formatting checks passed. A fresh default-feature CLI was copied after the final native source changes and its recency was checked before client/browser use.
- Full client suite final repeat: 557 files, 8,124 passed, 32 skipped. The initial broad run had 8,122 passed and two failures: temporary local config files were outside the typecheck program (removed from the checkout), and an existing GIF timing test observed frame two before asserting frame one under parallel load. Both affected files passed all 16 tests in isolation, then the full suite passed with four workers. No product/test behavior was weakened.
- Full browser suite: 1,122 passed, 1 failed, 5 skipped, 4 did not run (8.9 minutes), using the exact fresh CLI, existing complete plugin builds, four workers, and disabled trace/video recording. All four new purchase cases and the existing account/library cases passed. The single failure was unchanged `plugin-git-panel.spec.ts`, “claude commit rows open their own diff”: a click timed out waiting for the commit row. Its failure snapshot shows the summary still closed with its Show button visible; the test conditionally opens it using immediate `isVisible()`. Memory telemetry reached 62 MiB free, which is context rather than proof of causation. No G28 change touches the Git or summary path. Three following serial cases and the dependent timing case did not run. The original complete file reproduced 13 passed, one failed and three serial cases not run even with one worker. Fixing the test to await the deliberately closed fixture's Show summary control before clicking made the complete file pass all 17 cases. The dependent timing case then passed independently (10.6 ms per title frame against its 30 ms ceiling). A fresh Codex review of the complete inline test file found no defects. The same two-line readiness fix is published independently and included here; no product behavior, assertion or timeout was weakened. The original full browser run remains a failed run, followed by these specific successful verifications.
