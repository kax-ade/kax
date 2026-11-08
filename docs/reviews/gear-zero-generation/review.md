# Independent review triage

Self-review preceded external review. Claude inline attempts timed out after 45 seconds; fresh inline Codex sessions supplied the independent passes. All material was provided inline, so these reviews prove only what was visible, without outside callers or test execution.

Design pass: confirmed exact expectedCoinCost must accompany the server POST; confirmed permanent capacity/refund slots needed. Both corrected; design follow-up returned no concrete defect.

Journal pass: no concrete defect in the supplied earlier journal. Credential binding and integration were later reviewed separately.

Integration pass: three confirmed findings, all corrected. (1) Bind confirmation to disclosed spent/held under the journal lock, beyond the grant revision. (2) Subtract unresolved account-wide holds at atomic reservation. (3) Preserve generation-specific native uncertainty messages instead of purchase/download retry strings. Regression tests cover each; native guard mutations fail for (1) and (2).

Own native validation initially exposed stale cross-branch shared cadre-protocol artifacts; a targeted package clean rebuilt this worktree schema without source changes. First focused run had one test expecting SESSION_REQUIRED before opening its project view (corrected test reaches the intended native session gate), and a capacity loop received BUSY. Closing a locked descriptor alone can retain its flock while a cloned/inherited descriptor exists; an explicit-unlock guard and actual descriptor-clone regression cover this condition. The precise cause of that original BUSY is not established.

No review finding was silently discarded. No production paid generation, new OAuth, protected workspace isolation, automatic payment, or build purse is claimed.

Final source pass: confirmed an invalid top-level/earlier array asset ID suppressed a later valid ID. Each candidate is now validated before selection, retaining the 16-entry bound. The actual fake-server known-job workflow failed with the old code (null instead of genasset_output); the full restored native run covers the correction. Latest native attribution filter passed 10/10 before this follow-up. Six earlier actual guard mutants failed and were restored.

The asset-candidate correction received a fresh inline Codex follow-up (Claude timed out again), with no remaining concrete defect in the supplied routines/tests. Actual RegistrationDrop revocation test passed after restoring the earlier mutation.

Self-review aligned the journal filesystem tests with the existing local-macOS generation service and router tests: directory fsync is not a portable Windows operation. This changes no macOS test selection or runtime behavior. Windows generation support is not claimed.

Full real-relay Rust workspace passed 5,233 tests with 50 ignored. Both fmt checks and Tauri Clippy passed. Workspace Clippy initially reported an overlong settlement argument list and adjacent one-line conditionals. Settlement fields are now a named receipt and the confirmation guards are expanded; focused native tests and both Clippy passes are re-run on that follow-up.

Final host copy uses a dedicated Set allowance button (including Chinese), so the action names the persistent grant. Isolated host/dialog tests passed 15/15; an initial wrong-working-directory invocation discovered no files and is not counted. Production typecheck then caught Playwright-only exact locator options accidentally used in two DOM assertions; those options were removed before re-running production/typecheck/full client. An earlier normal Vitest setup without the explicit binary started an unnecessary default-target Cargo build, which was stopped; it supplied no validation. Nonclient first setup lacked nested ui-studio/editor dependencies; the complete selected suite was re-run green after restoring own links.

Receipt refactor follow-up: fresh inline Codex returned no concrete defect after another Claude timeout. Corrected focused native193/0fail/20ignore, workspace/Tauri fmt and all-target/all-feature Clippy and fresh CLI passed. Immutable CLI/source-recency receipt retained; initial Clippy failure remains disclosed.

Final frontend checks: plugin packages, production build, full workspace typecheck (including Go vet), ESLint, and standard full client suite passed: 8,130 tests across 558 files, 32 skipped. Host-copy independent fresh inline Codex follow-up found no concrete defect after Claude timeout. Real browser generation workflows and full browser suite remain queued; a draft published before that slot must state browser/screenshots pending. Full nonclient TS/plugin tests and uncached real-Postgres Go passed; Go lint and notices passed. Playwright discovery passed: 1,135 cases in 211 files; listing did not run browser assertions.
