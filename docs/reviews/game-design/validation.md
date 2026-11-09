# G13 validation

Reference: read-only `gear-zero-desktop@39ae325a11776b6606d2e3cee5d38a9e4f79f5a2` product/design
behavior documents. Implementation is original. Core stacks on G12 #1598 (`56328d7d8`); plugin
stacks on #35 (`fa75f71d`). Plugin PR: [#36](https://github.com/Gear-for-games/gear-cadre-plugins/pull/36).

## Completed checks

- Game Design plugin: **43 passing**, including real filesystem writes, actual Node child-process
  framed IPC and DOM interaction. Chapter conflicts, unchanged instructions, unknown JSON keys,
  stale metadata/values, changed game/notes targets, traversal/links, upload bounds/retention,
  stopped/live/unknown lock owners and malformed/future metadata are exercised.
- Focused core Library/roster/frame checks: **52 passing**. The new unreadable-project-cover
  regression observed red against the prior fallback and green after its removal.
- Other TS/plugin workspace packages: **34 projects passed**, including protocol Go conformance.
  Existing opt-in/environment skips remain skips; no passing claim is made about those cases.
- Full client suite against a freshly compiled native CLI: **563 files / 8,209 tests passed,
  33 existing skips**. This includes the new actual packaged Node-service integration and the
  recovery-key daemon cases. Earlier no-native and intermediate failing runs are superseded by
  this complete run; the temporary root `.ts` test configs were removed before it.
- Full uncached `go test -count=1 ./...` passes against the coordinator’s isolated PostgreSQL
  database, including `internal/db`, registry and server cases; this is not a no-database skip run.
  The optional S3 round trips were not enabled. Go formatting/staticcheck pass for both modules.
- Full client typecheck, repository ESLint and repository Markdown links pass. Production package
  builds for the current Game Design and Library sources pass, including packaged service files.
- Targeted Playwright: **9 passed**, 0 failed, 0 flaky (four Game Design, five Library).
  These use explicit GUI scenario filesystem/service doubles, not a native-service claim.
  Final dark/light, metadata, narrow, chapter-conflict and reference-board screenshots were
  rendered and inspected. Inspection found a host-theme CSS variable collision; private `--gd-*`
  variables fixed it, then final light/reference-board images were inspected again.
- Five deliberate safeguard mutations each produced an assertion failure: chapter conflict,
  trusted write authority, relative confinement, manifest version and image width. Restoring the
  implementation returned all plugin tests green. Initial parser/store/Library implementations
  and the final target/malformed-data fixes also have observed failing regression evidence.

## Native checks

A fresh CLI was built from this worktree, copied outside the shared target, and checked to be
newer than every Rust source before use. The actual packaged service test passes through an
isolated real daemon: authorized project selection, chapter merge preserving external edits,
metadata/tool read consistency, unchanged AGENTS.md, traversal refusal and disabled-plugin
admission. The complete client suite above also used this same fresh binary.

The first native run exposed a test-contract mistake: the generic router wraps internal dispatch
values in `{ok, value/error}`. A second exposed the test's noncanonical temporary directory: the
write authorizer matches the registered project path, so the test must use `project.add`'s returned
path. Correcting the test to use these real contracts made it green without changing product
code or weakening authorization.

The complete native workspace run exercised **5,212 cases**, with **50 existing ignores**.
Three assertions initially failed because the newly bundled plugin was missing from a sorted
expected list, a second plugin count and the generic Node-service roster. After correcting those
expectations, the affected complete `cadred --lib` suite passes: **1,224 passed, 23 ignored**.
All other workspace targets passed in the original full run, including live Go-relay cases.
Both workspace and Tauri Rust formatting/Clippy checks pass with all targets/features and
`-D warnings`. Tauri's build script warns that this worktree's sidecar placeholder is empty;
this was a lint check, not a packaged desktop build. Native runtime evidence uses the separately
freshly built CLI above.

The coordinator owns Cargo/protocol generation, database and broad browser scheduling. Interactive
processes and caches were left untouched. An accidental early on-demand local Cargo build was
stopped; its newly created regenerable target alone was removed with the coordinator's explicit
authorization. It supplies no test evidence.

## Limits and review

The [review record](./code-review.md) triages every independent implementation finding and the
[plan review](./spec-review.md) records all seven plan findings. Claude was unavailable; fresh
inline Codex sessions supplied the independent passes and ran no tools/tests.

Portable Node paths retain read/open/replace races against malicious concurrent directory swaps.
Fingerprints/inodes and the cooperative lock do not make a transactional sandbox. Snapshots read
files separately. Removed/interrupted images remain retained. Translation, runtime wiring,
publication, score submission and paid/inference actions are outside this authoring editor.
