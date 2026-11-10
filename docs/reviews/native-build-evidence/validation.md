# Validation of native build evidence

Validated on macOS against producer core
`194b78fa57b132df81bd451b59d69047e539b72a` (runtime checkpoint
`f0698da759ad89e59565db2afe2d3284d9b30554`) and producer plugin
`352389f63a1d8903a40af993b9e89d34223e472d`. The consumer plugin is
`695592dca9d4fe7dc610a81910265f82b5ffb463`, Game Build version `0.3.0`.
The branch also includes the producer's final documentation-only checkpoint
`b6f57c090e6fd7c8f4c46635a74a4661aa1fc4d1`; it changes no tested source.
The final source/product checkpoint is `47a978ce8ea52214c087d00aae0db3ffeb7badde`.
The following evidence-only commit adds this record, review reports and scenario screenshots;
it changes no product source. The production frontend build and scenario Vite process started
before product commit `47a978ce`, while the actual source tree already matched that checkpoint.
The production bundle's embedded build label was inspected and names `b6f57c090`, not
`47a978ce`. The initial long-lived scenario server's label was not independently recorded.
The browser source behavior coverage is unchanged.
The final corrected browser run restarts only its isolated Vite process after this product commit;
no product source changes accompany that environment correction.
This is a stacked draft pair; it is not merged or production acceptance.

## Native and SDK behavior

The isolated-judge tests exercise actual image admission, native receipt custody, private-checkout
worker joins, single-use acceptance, provider changes, cancellation and exit uncertainty, restart
recovery and the final enable/generation race. Adapter/SDK tests submit the exact PNG bytes as
structured image blocks to the actual pinned Claude SDK with a fake CLI. No paid inference was
performed, and no actual served model is inferred from a configured model.

The first full Rust run recorded 5,450 passing, five failing and 53 ignored tests. Two failures were
producer test expectations: the bundled-manifest list omitted Phone Check and the console-spawn
scanner omitted two macOS-only hidden-playtest files. Their independently reviewed correction is
producer commit `194b78fa57b132df81bd451b59d69047e539b72a`.

The other three failures were the real-Git build test observing a simultaneous worker peak of one
instead of two, and two phase-wait deadlines. Both workers' completions/checks were present in the
first case. A complete 47-case build-execution rerun with two Rust test threads passed in 119.90s,
including those three cases. This records the observed difference without asserting its cause.

The corrected final full Rust workspace run passed: **5,455 passed, zero failed, 53 ignored**.
It used `cargo test --workspace --locked --no-fail-fast`, `RUST_TEST_THREADS=2` and an actual
built Go relay via `CADRE_GO_RELAY_BIN`; live relay tests were not opted out. The daemon library
alone passed 1,445 tests with 26 ignored in 174.10s. The log is
`/tmp/cadre-g16-rust-workspace-final.log`.

The full Rust lint floor passed both workspace/Tauri format checks and both all-targets,
all-features, locked Clippy runs with `-D warnings`. Clippy first reported a mutex guard's lexical
scope in the new judge test, despite its explicit `drop`; replacing that with a block made the
guard's end clear. This test-only correction follows the full workspace run. The final lint log is
`/tmp/cadre-g16-lint-rust-restored.log`. Tauri emits its expected warning that the empty development
sidecar placeholder cannot be used for packaging; this validation does not claim an installer build.

The seven affected judge tests passed after that lexical-scope correction. A final production CLI
build (`cargo build -p cadre-cli --locked`) then passed. A source-newer-than-binary comparison was
silent before copying it to immutable `/tmp/cadre-g16-exact-cli-final`. Its SHA-256 is
`85e8df477ba616055ddbe632c8229516764b7f6b0f6f115fb28d91529cfdda79`; the final client and browser
runs use this copy. Its `--version` reports `cadre 0.2.25 (commit 194b78fa5, protocol 0.1.1,
macos native)`: the CLI was built from the then-uncommitted final native source, so the stamp
names the parent test checkpoint rather than product commit `47a978ce`. Source freshness and
binary identity are established by the source-newer comparison and SHA-256, not that label.
An earlier immutable copy was used for the first client attempt, before the
test-only scope correction. No shared development daemon or desktop process was replaced.

## Frontend, packages and server

Final focused player lifecycle, native-observation, execution and proof-host tests passed **107/107** in 2.69s; the direct production
authority-seam case passed. The full Game Build plugin suite passed 41/41. Native-player JavaScript
tests passed 11/11. TypeScript checking, full ESLint, production client/plugin build, Go lint and
the full Go suite with a real Postgres database passed. Other TypeScript/plugin suites passed in
a split run: a missing worktree dependency link first stopped project-coordinator; repairing that
link and resuming the package run passed. The SDK package passed 102 tests with six explicit skips.
These are local development results; object-store/live-account opt-ins were not enabled.

The first completed full client run passed 8,306 tests with 33 skipped and one failure. The
provider-recommendation check exposed the worktree's inherited `claude-host/node_modules` link
resolving SDK `0.3.292` instead of the manifest's `0.3.310`. Replacing only this worktree's dependency
link with isolated links selected the correct SDK (`claudeCodeVersion` `2.1.310`), preserving the
shared checkout. The complete host SDK suite then passed 102 tests with six explicit live-account
skips against the actual pinned SDK, including structured exact-image input. The full client suite
was rerun with that corrected dependency resolution; the original failure log remains intact.
Several partial reruns were interrupted to refresh the CLI after the Rust test-only correction
and settle the late host lifecycle findings. They are not counted as completed suite evidence.
The final complete run uses the freshly built production binary and settled source checkpoint.

One complete settled-source run then passed 8,325 tests with 33 skipped and one failure in
328.12s. The sole failure was the revision metadata check: Vitest embedded startup HEAD
`b6f57c090`, and the author committed product checkpoint `47a978ce8` one second later, so the
later test read a different HEAD. This was an avoidable validation scheduling error. No source
behavior failed. The final complete rerun kept HEAD fixed for its whole lifetime and passed **8,326 tests with
33 explicit skips across 569 files**, zero failed, in **365.82s**. Its log is
`/tmp/cadre-g16-client-stable-head-final.log`.

After the settled lifecycle correction, an explicit top-level `pnpm typecheck` also passed across
the workspace, including the client `node scripts/tsc.mjs --noEmit`; the final production client
build independently begins with `node scripts/tsc.mjs -b`. Final full ESLint covers that same source.

The client suite uses the immutable exact CLI, built plugin packages and two explicit Vitest
forks. An earlier attempt using generic `maxWorkers` was interrupted when process inspection
showed that the repository's explicit `poolOptions.forks` still selected more forks; the final run
sets that pool's min/max forks directly.

The first full browser run passed 1,149, failed two, skipped five and did not run two serial
successors in 11.5 minutes. Both failures were direct dynamic imports of workbench singletons:
scene-assets saw no filesystem, and restore attempted duplicate serializer registration. The
long-lived Vite process served `services.ts?t=1794176025687` to the scenario while these tests
imported bare `services.ts`. Restarting only the isolated Vite process at settled source removed
the timestamped URL. Both complete affected files then passed **8/8 in 19.8s**, including the
serial successors, without product changes. The corrected complete standard browser run passed **1,153 tests, five explicit skips, zero
failures in 11.6 minutes**, with all serial successors and the standalone timing project running.
The timing case measured **10.7ms per title frame** against its 30ms ceiling; paint contribution
was 0.61ms per row. The final log is `/tmp/cadre-g16-browser-stable-server-final.log`.
The initial failure, before/after served module and trace artifacts remain under `/tmp`, including
`/tmp/cadre-g16-browser-first-artifacts`. This evidence does not attribute either failure to memory
pressure. Final repository link validation checked 349 Markdown files with no broken links.

## Falsification and review

Removing the native final admission fence made the actual regression fail at
`assertion failed: refused.is_err()`. Restoring it passed the regression. Disabling sticky host
authority observation caused three real failed assertions covering reads, play and paid-start
responses. Disabling prompt/reply digest verification caused the substituted-text rejection test
to fail. All mutations were restored before final validation. Removing shared frame reservation admission
separately produced three failed regression cases and passed after restoration. The final scoped
cleanup regressions produced five failures before correction, followed by 106 passes. An additional
teardown reservation regression then failed before its fix; the settled set passed 107/107. The
original twin-success doubles do not establish a production daemon leak: native admission holds
a mutex across the same-context/instance active check and insertion.

The implementation received self-review followed by fresh independent inline review sessions.
Claude's first native pass failed with HTTP 503/no available accounts, so fresh Codex sessions
reviewed native and frontend artifacts. The first 14 findings were confirmed and fixed. Nine later hypotheses were individually triaged:
six confirmed lifecycle defects were fixed, two were narrowed to host admission/cleanup defense
because the native router prevents overlapping starts in the same context/instance, and one was
defensive malformed-response cleanup. This totals 23 hypotheses: 20 confirmed fixes, two narrowed
findings and one defensive case. The final fresh scoped fix review found no remaining defect in
its supplied artifact. See [review triage](./review-triage.md)
for individual findings and the limits of inline review.

## Rendered scenario evidence

The final render covers dark/light at 1280px and dark at 390px. All three reported zero page errors
and retained one native frame after the host gesture was denied and the ledger refreshed. The
screenshots show the worker frame, separate capture/judgment facts, unknown rubric total, disabled
before-consent action and mandatory two-image host confirmation. The host modal scrolls the complete
frozen prompt and hashes above its fixed action footer. The final denial buys no inference.
The author visually inspected the final consent, light worker evidence, 390px quote and evidence
PNGs; root independently viewed
the corresponding evidence, quote and consent layouts. These are explicit scenario doubles. Rendered assets include the
[host consent](./host-consent-dark-1280.png), [narrow worker evidence](./evidence-dark-390.png),
[narrow quote](./quote-dark-390.png), [light worker evidence](./evidence-light-1280.png),
[dark worker evidence](./evidence-dark-1280.png), [dark quote](./quote-dark-1280.png) and
[light quote](./quote-light-1280.png).

## Evidence limits

The browser scenarios use explicit native/SDK doubles; screenshots demonstrate rendered evidence,
unknown scores and mandatory exact-image consent, not a real paid judgment or physical phone.
macOS native capture/handoff is the supported path; Linux execution remains available but does not
gain native capture. Model opinions do not establish complete gameplay, phone performance, heat,
battery use or frame pacing. Protected workspaces and OAuth are excluded.

Full raw local logs are retained under `/tmp/cadre-g16-*`, including the initial failure and
falsification logs. The portable result and review record is this directory; temporary logs are
not repository artifacts or a claim that another machine ran these commands.
