# Message funding verification

The finite workflow is stacked on human-input provenance #1656. Plugin draft [#79](https://github.com/DASHUIBOJI/gear-cadre-plugins/pull/79) is pinned exactly at `65efef0cc43bc952702217bf45d5086a93a3eea7`. OAuth, protected workspaces and unlimited spending are outside this slice. All billing/provider execution used scripted native adapters and fake servers; no production paid generation, account write, registry publication or merge occurred.

## Completed checks

- The full Rust workspace passed with the real locally built Go relay, no live-relay opt-out: 5,571 passed, 53 existing ignored, across 173 test binaries/doc groups. The Gear Zero focused run passed 234 cases, with 20 existing ignored, including all 32 new controller/runtime cases.
- Workspace Clippy across all targets/features and rustfmt passed. Four routine own lints were fixed after the broad run; controller 18/18, generation tests and all-target/all-feature workspace Clippy passed again. The final CLI was rebuilt after those corrections.
- The Tauri shell passed 153 tests, Clippy and formatting.
- Final full client run: 581 files passed, 8,456 tests passed, 33 existing skips. Native script tests also passed. The final immutable CLI was used, with no Rust sources newer than its copy.
- Full Chromium: 1,193 passed, five existing skips, 21.1 minutes, two workers. This includes all four new light/dark, narrow cancellation and uncertain-send cases. Separate focused execution also passed 4/4. The complete light/dark review disclosures and narrow retained-draft screenshots were inspected after the broad run.
- Production client/plugin build, full nonclient TypeScript/plugin tests and protocol Go conformance, real-Postgres full Go suite, Go lint, TypeScript lint/typecheck and documentation link checks passed. The last polling/schema repairs passed another 38 focused UI tests, TypeScript lint/typecheck, and nine AJV schema boundary cases.
- Isolated timing passed separately: one case, 22.4 seconds, one worker on a quiet machine. Title frames measured 10.9 ms against the 30 ms ceiling; roster rendering added 0.53 ms per row. This is separate from the Chromium count above.

The final native CLI copy was `/tmp/cadre-g28-message-exact-cli`, 146,349,952 bytes, SHA-256 `ef1baa937832870112b3f0f7d91ae90be5e0ad0771a54de4a5afb276a9754642`. The shared Cargo target can be refreshed by another worktree without changing this artifact.

## Deliberate falsification and review

Disabling standing-token validation, durable receipt revocation and session-incarnation admission checks made six native regressions fail; the restored code passed all 234 focused cases. Replacing the complete financial disclosure with the generic truncated preview failed its long-message regression. Removing status request ordering failed the strengthened delayed-response regression; restored ordering passed all 38 focused UI cases. The first delayed-response test was too weak because a mode change caused an immediate corrective poll; it was strengthened to keep message mode unchanged before counting it as evidence.

One full-client rerun failed only `buildVersion.test.ts`: the implementation commit changed HEAD while the Vite-defined build revision was already captured. That orchestration error was corrected by freezing HEAD and rerunning the full suite; the final 8,456-pass result above includes the revision test. Failed-run logs were retained separately.

Claude review was attempted and returned 503 “No available accounts.” Fresh Codex sessions then reviewed inline artifacts without tools. Every finding was checked against source, fixed and reverified; the final incarnation and polling/schema follow-ups found no visible defects in their supplied artifacts. [Triage](triage.md) records all findings, repairs and limits. These reviews do not claim tests or callers outside the pasted material.

## Reproduction

Build a current native CLI and a Go relay, set `CADRE_GO_RELAY_BIN` for the full Rust workspace, and export the development Postgres `DATABASE_URL` for the full Go suite. Build plugin packages completely before starting client/browser global setup; do not overlap plugin builds with readers. Use a freshly built `CADRE_TEST_BINARY`, `CADRE_PLUGIN_PACKAGES=reuse`, a checkout-specific `CADRE_E2E_PORT` and two browser workers. Run the `timing` project alone with `--no-deps --workers=1` after other heavy jobs end. Keep HEAD fixed while revision-asserting suites are running.
