# Validation of finished-build landing handoff

Baseline: core #1654 `1ba770cf4257894e0ce0a81423a14906e4410aa6`, plugin
#76 `d40e653a313137f6fe0c0d373c5e4055847aa5d8` (both verified open draft,
unmerged, without auto-merge). This is a separate stacked slice; G09 remains
deferred and OAuth excluded. No merge or publication to the plugin registry.

## Review

Self-review then fresh independent inline Codex design, native implementation,
follow-up implementation, UI/host/docs and Stop-boundary reviews. The first broad
implementation reviewer timed out without findings; the smaller retry finished.
All findings and their source-backed triage are recorded in design.md. No review
executed tests or inspected source outside its supplied packet.

## Completed checks before native and browser lease

- Real disposable Git landing filter: 15/15 passed before the final admitted
  checkpoint/settled-Stop refinements. Final six-test native regression filter passed after the admitted checkpoint
  and settled-Stop refinements (29.08s).
- Game Build plugin: 14/14 passed, including pending repair, exact displayed
  parents and old-check boundary. Pending-Resume bypass and hidden old-runtime
  recovery mutants each failed, then restored 5/5 passed.
- Host bridge: focused no-global-setup 2/2 passed. Bypassing acceptance host
  confirmation failed the regression; restoration passed 2/2.
- Nonclient workspace test floor: 29 suites invoked with their authored test
  scope. 27 initial green. Protocol had 593 pass/1 fail: the untouched baseline
  envelope flood test raises a Zod RangeError (also reproduced by the parent
  coordinator's independent baseline floor and a direct Node22 focused rerun).
  No protocol source differs from the exact baseline. This remains a known red
  floor, not a landing-handoff regression or a claimed green run.
- The first UI Studio invocation duplicated --maxWorkers when adding local
  worker limits, so it rejected its CLI before collecting tests. The canonical
  authored `pnpm run test` rerun passed 137, skipped 1; no integration suites were
  silently added and no source fix was needed for this launcher error.
- All 6 nonclient package typechecks passed.
- Real Postgres Go floor: direct `GOFLAGS=-count=1 go test ./...` with the leased
  local database passed (server package 121.247s). Object-store round trips remain
  subject to the existing explicit S3 fixture gate; no live object-store claim.
- ESLint, gofmt/staticcheck, changed Rust formatting and doc links passed (325
  Markdown files). Rust Clippy and full native/Tauri floors await the native lease.
- Protocol/crypto/transport/adapter built from this worktree's source under Node
  22. Client workspace aliases point into this own checkout; external package
  dependencies are shared read-only through per-package overlays. No pnpm install
  changed a donor dependency tree. An initial pnpm build command attempted its
  automatic modules-layout check and safely aborted before purge; direct tsup
  builds then passed.

Native process turns in the build tests are synthetic; Git, check programs,
worktrees, custody and journal behavior are real. Browser fixtures mock native
responses. These checks do not establish live provider operation, gameplay or
visual quality scores, OS containment, or production OAuth/security isolation.


## Final targeted native falsification

Both meaningful native mutants failed the intended new assertion: removing both
ordered raw-parent checks allowed a same-tree single-parent commit to be accepted
(10.13s); removing admitted checkpoint fences published Ready after Stop instead
of retaining Checkpointing (8.28s). Both sources were restored in finally blocks;
the complete six-test landing/delivery filter then passed again. Separate UI and
host confirmation mutants are recorded above.

The first final native compile found stale shared Cargo artefacts from another
worktree (protocol fields and daemon methods unavailable despite their presence
in this source). Scoped clean of cadre-protocol/cadre-daemon restored compilation;
no schema or source regeneration was used. The first six-test run then had two
fixture failures because simulated restarts retained the old singleton scheduler
store lock. Dropping old Services and clearing the old router before restart,
as the existing baseline tests do, restored all six. These failures are retained
as build-cache/fixture diagnostics, not product bugs or discarded red results.
