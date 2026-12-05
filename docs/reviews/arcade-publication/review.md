# Arcade publication/remix validation

## Review and triage

The implementer self-reviewed the design, native authorization/token lifecycle, host custody, view lifecycle, public API contract and final diff. Claude's inline/no-tools review did not return within its 60-second deadline. A fresh Codex session reviewed pasted design, full new files, surrounding authorization context and tracked core/plugin diffs. It reported two concrete findings:

1. **Confirmed:** task/project/credential refusal before native token removal allowed replay after restoring local state. Matching tokens are now removed before those fallible checks inside the authorized, locked handler; dispatch routes there before generic project admission. A regression restores task/credential/Help state and proves the refused token stays consumed.
2. **Confirmed:** an initial connection rejection escaped visible view error handling. Connection is now inside the visible request lifecycle, and Refresh reconnects. A regression proves both the error and recovery.

Fresh follow-up sessions returned no further defects, including after the final accurate Arcade consent labels, component regression, Store editor labels and system font correction. The full client run also caught the Store counting Help's hidden task-only delivery editor as a second visible editor. Filtering it before counting preserves the lobby Open label. A new project-scoped regression distinguishes Sync/Arcade and opens Arcade; all 106 Store cases pass, and restoring duplicate labels makes the new assertion fail. A fresh final Store review returned no further defects. No findings were silently discarded. Reviewers inspected only supplied text and ran no tools or tests.

## Behavior checks

- Eight native fake-HTTP tests cover read-only preparation, exact publication version and notifications off, replay, stale account/owner/version/capabilities, origin/root/credential/expiry binding, uncertain responses, explicit remix, late local/credential changes, contribution admission, full trusted native dispatch and early-refusal replay.
- Two native mutations (remove owner guard; remove reviewed snapshot comparison) produced assertion failures. Source restored and all eight tests passed again.
- Six host/view mutations (remove gesture, remove single use, spoof disclosure, remove expiry, allow late disposed commit, remove binary JSON decoding) each produced assertion failures. Source restored and relevant suites passed again.
- 33 host/component tests and seven Arcade view tests passed after the consent-label and connection/binary fixes.
- Twelve plugin packaging tests passed; documentation links passed.

## Broad verification

- Full Rust workspace with a freshly built real relay: **5,209 passed, 50 ignored**, all 171 test/doc-test summaries green. The opt-out environment was not used.
- `cargo fmt` for workspace and desktop shell, all-target/all-feature Clippy with warnings denied for both: passed. Tauri warned that its unpopulated packaging sidecar bundles no CLI; this was lint, not a packaged-app claim.
- Full client suite: **557 files, 8,127 passed, 33 skipped**.
- All non-client workspace package suites: passed, including **113** Sync tests and Go against the dedicated Postgres database. Go was also run independently and passed. Object-store round trips skipped without the explicit S3 test credentials/opt-in.
- Go lint, final client TypeScript, repository ESLint, documentation links and whitespace: passed.
- Exact native CLI rebuilt from this worktree, Rust-source recency compared, copied before the shared target was released. Plugin package reuse completeness checked; only this worktree's changed Sync package was rebuilt, preserving unchanged donor packages.
- Four focused Chrome cases passed on the final rebuilt frame: dark/light publication+remix, cancellation and cloud changes during host review. Narrow actions are asserted inside the viewport.
- The reviewed existing Git-summary readiness correction is mirrored unchanged from [#1627](https://github.com/Gear-for-games/gear-cadre/pull/1627), commit `29d58d16b84f2591c291163a07f935d256f40df3`; no production Git behavior changed. The three Store layout lookups are scoped to their exact details buttons, mirrored unchanged from reviewed [#1620](https://github.com/Gear-for-games/gear-cadre/pull/1620), commit `166680d6629bb11b51f5779bf6092250a81d3e98`; this disambiguates the new second Sync editor title without changing production layout.

Final broad browser verification used Node **22.23.4**, Playwright **1.64.1** with its bundled headless Chromium, the normal worktree Vite server, four workers, no retries and tracing off: **1,125 passed, one failed, five skipped and one dependent timing case did not run**, in nine minutes. The sole failure was the unchanged `start-page.spec.ts:75` editor-tokenization readiness check exceeding its existing 25-second budget. A bounded uninstrumented retry of that exact case under the same standard setup, one worker, passed **1/1 in 4.1s**; the prior console-instrumented diagnostic also passed without a source fix. The broad run remains non-green: neither baseline reproduction nor the tokenizer failure's root cause was established. The failing test and its timeout are unchanged.

The dependent timing case then ran independently with one worker and `--no-deps`: **1/1 passed in 15.9s** (9.8ms per title frame against its 30ms ceiling).

Earlier verification attempts are not counted as a clean broad result: one was stopped when a missing worktree production bundle caused boot fixtures to return 404, then the exact production bundle was built successfully. An installed-Chrome/Node-26 broad attempt reported **1,114 passed, 12 failed, five skipped and one not run**. An affected-file rerun reported **36 passed, 11 failed**; using the standard Node-22/bundled browser, the same affected group reported **46 passed and the one start-page timeout**. No private Sync/Help production changes were made to explain away those differing results. The final standard broad run passed the Arcade, private Sync/Help, plugin opening, Git and Store checks.

## Rendering

Final rebuilt frame and real host dialog were inspected in [dark](arcade-dark.png), [light](arcade-light.png), [dark confirmation](arcade-dark-confirmation.png), [light confirmation](arcade-light-confirmation.png), [narrow dark](arcade-narrow-dark.png) and [narrow light](arcade-narrow-light.png). Initial captures exposed generic web-address wording and a fallback serif font; accurate Arcade consent text and the panel system font fixed both. The narrow test now requires the control inside the viewport.

## Limits and scope

Only fake HTTP and the explicitly named in-memory scenario daemon substitute exercise public effects; no public game, account or paid writes were made. The browser uses the real built Arcade frame and host bridge. Production OAuth, private upload changes, Help delivery changes, paid actions and runtime leaderboard declaration work are excluded.

Native/direct daemon callers remain inside the trusted local owner boundary; the daemon does not authenticate a GUI gesture. The API has no published-version/remix compare-and-swap, so another client may race after the final read. Publication pins the reviewed version ID and disables player notifications. Uncertain write responses never auto-retry.
