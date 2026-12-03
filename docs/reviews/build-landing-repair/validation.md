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

## Package and focused checks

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
  Markdown files). Final native/Tauri floors are recorded below.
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

## Full native and client floor

The full Rust workspace passed **5,382 tests, 0 failed, 51 ignored** with this
worktree's real Go relay, not the live-relay skip switch (584.97s including
compilation). Tauri passed 143 tests and its all-target/all-feature Clippy and
format checks. Workspace all-target/all-feature Clippy caught one new
`needless_question_mark`: returning `Ok(store.read(id)?)` was simplified to
`store.read(id)` with no behavior change. At final native source commit
`400b698db237f0c8f3ac36742476e9f3e01c8072`, Clippy and formatting passed and the
complete `landing_` regression filter passed 17/17, including all six new repair
and delivery tests. The full workspace result precedes only that equivalent
return-wrapper simplification; it is not mislabeled as a second full run.

A normal CLI build from the final native source was copied into an immutable
task-local executable before releasing the shared Cargo target. Its build stamp
is `cadre 0.2.25 (commit 400b698db, protocol 0.1.1, macos native)`, 138,760,512
bytes, SHA-256
`dc3a7d717ff4842afe2e4bcc407a7c15cfefe7e6eee1b8f16a32addfe793c6e2`.
The [native manifest](./evidence/native-inputs.json) records 720 exact native
inputs and verifies the real external production includes (the Godot helper and
three provider JSON documents) byte-for-byte inside that binary. Shared vectors
are recorded as test inputs. This baseline has no Blender helper embeds; none
are implied by the manifest. Later evidence-only commits do not change native
inputs or require a new binary solely for Git metadata.

Using that immutable binary, all client Vitest files passed: **8,196 passed,
32 skipped, 563 files**, 50.97s. Client TypeScript and both production Vite builds
passed; the final rebuild (14.77s) stamps the same final source revision.
[Artifact hashes](./evidence/frontend-artifacts.json) distinguish the built
production documents from the source-server suite.

## Browser evidence

Four focused coordinated-build browser checks passed under the shipped
production CSP against this worktree's rebuilt plugin/client and immutable CLI,
including 390px/1280px retained merge and separately confirmed acceptance. The
final-stamp repeat passed 4/4 in 3.2s. The captures were opened and inspected:
[390px](./evidence/build-landing-repair-390.png) and
[1280px](./evidence/build-landing-repair-1280.png). The narrow view wraps object
IDs without horizontal overflow; the lower instructions/action require normal
vertical scrolling. These are mocked native transitions; real Git evidence is
separate above.

An initial supplemental static-production broad run used the wrong harness for
existing source-import tests. It was stopped after 448 passed, 4 failed, 1
skipped, 2 interrupted and 687 not run (5.4m). Three failures were 404 imports of
`/src/plugins/gameBuildStore.ts` or `gameIdeasStore.ts`: those tests require the
canonical Vite source server. The fourth was unchanged effort-picker bounding
box movement, y=581 to 537 with unchanged dimensions, amid low-memory reports.
The interrupted run is retained as red evidence and is not a green full floor.
All four cases passed in the subsequent canonical source-server run; the complete canonical result is **1,137 passed, 5 skipped** (19.4m), followed
by the isolated timing project **1/1 passed** (23.6s), 11.2ms/title frame against
a 30ms ceiling. No retries or source/HEAD changes were used during these suites.

A separate supplementary [390px action capture](./evidence/build-landing-repair-390-action.png)
was opened and inspected after scrolling to the acceptance action. It shows the
manual-resolution/unchecked-result explanation and the wrapped explicit action.
The capture check passed 1/1 against the same production bundle. Its first
launcher attempt failed before collection because the temporary directory lacked
ESM package metadata; adding task-local `type: module` fixed the launcher without
changing repository source. That diagnostic is retained in the log archive.
Final ESLint and documentation links passed. The evidence folder includes
[compressed validation/review logs with local home paths redacted](./evidence/validation-logs.zip), individual
meaningful-mutant results, result summaries and exact native/frontend hashes.
All 720 native input hashes remained unchanged after Cargo lease release.

The final fresh independent inline Codex evidence review returned `[]`: no
concrete defects visible in the supplied native delta, validation narrative and
result summaries. It used no tools and verified neither tests nor screenshots
independently. Self-review checked the exact-source hashes, failed-run retention
and production/source harness distinction before that pass. No new finding
required triage. The prior reviews' confirmed/rejected findings remain in
design.md. This is the same-harness fresh-session fallback; the other harness was
unavailable during the earlier review attempts.
