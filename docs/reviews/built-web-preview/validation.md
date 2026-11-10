# Explicit build before web preview — validation record

G17 follow-up: explicit build before frozen web preview. This record separates
executed evidence, retained failed attempts and remaining product boundaries.
The broad browser run had one timeout; its complete affected spec passed later.

## Scope and source

Original source: Gear Zero Desktop commit
`39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`, preview/build/toolchain entry points
listed in the [design](../../superpowers/specs/2026-11-09-built-web-preview.md).
The new action reviews and executes an existing local package build and captures
its public HTML output. It does not complete hidden automated playtests, general
engine support, dependency setup, development servers or hot reload. G09 remains
deferred; OAuth is excluded. Project scripts have owner access, including network
and arbitrary accessible file writes. No paid/inference or production calls.

## Independent review and triage

The author reviewed the design and native implementation before each independent
pass. Claude timed out after 45 seconds. Fresh inline Codex CLI sessions were used
as fallback, with complete relevant source supplied in the prompt and no tools.
The first high-effort design fallback also timed out; the low-effort retry returned
no concrete visible defects. Review is limited to the supplied material and runs
no tests.

Native implementation findings, all confirmed against source:

1. A concurrent finish failure could finalize another active publication. Removed
   the generic error finalizer and gave each publication a UUID and owned cleanup.
2. Dropping a finish RPC could strand `publishing` and lose its capture. An RAII
   guard now settles only its own abandoned publication and preserves the old run.
3. Cancellation between the worker's lifecycle check and successful finalization
   could store a ready capture after cleanup. Cancellation and terminal storage
   now synchronize through the same progress mutex; cancellation clears finished
   captures even without a remaining worker. Regression covers both orderings.
4. A publishing job retained its old ready timestamp and could be evicted after
   60 seconds while still in flight. Publication clears terminal time; the
   concurrency regression verifies active publication survives registry pruning.

5. Final native/probe review found the parent registered its child exit listener
   after build polling. An early child exit could be missed and hang cleanup.
   The exit promise and timer now start immediately after spawn; early exit is
   refused. An actual exit-immediately helper failed in 1.45 seconds, then the
   real build/WebKit probe passed again.

No finding was rejected or silently omitted in these native passes. The four
native lifecycle regressions pass in the focused suite. Final native review used
fresh inline Codex after Claude timed out45s and found only the probe issue above;
its correction is verified with actual negative and restored positive runs.

Local review artifacts (not portable test evidence):
`/tmp/g17-built-preview-design-{claude,codex,codex-low}.json`,
`/tmp/g17-built-preview-backend-{claude,codex}.json`,
`/tmp/g17-built-preview-publication-codex.json`, and
`/tmp/g17-built-preview-cancel-review.json`.

## Executed native evidence and preserved attempts

- First compile failed on the SHA array's unsupported LowerHex formatting and a
  borrowed URL outliving a temporary mutex guard; an unused import was also
  removed. Corrected focused native run:76pass/0fail/1explicit Viteignore.
- The installed local Vite test ran separately with `--ignored`:1pass. It builds
  actual TypeScript through npm and verifies the frozen HTML publication.
- Tauri all-feature desktop tests:153pass. Probe example compilation passed; the
  empty bundled CLI warning applies to this development probe, not a packaged
  installer or sidecar claim.
- Real uncached Postgres Go and all nonclient TS/plugin suites passed. Full
  client run passed8,251/32explicit skips across563files plus11native artifact
  checks, using a mechanically source-fresh immutable CLI. That run predates
  the approval-footer-only copy correction; its targeted red/green regression
  and final production/browser rechecks are recorded below. Go lint and
  third-party notices passed. Full real-relay Rust passed5,347/0failed/52explicit ignores,
  172completed result targets; the extra ignore is the installed-Vite case run
  separately above. Both workspace/Tauri fmt and all-target/all-feature Clippy passed.
  Initial Clippy found a test mutex guard considered live across await despite
  explicit drop; replaced it with a lexical scope, reran the regression1/1
  and both lint floors green. Runtime code unchanged; broad browser snapshot
  started before that test-only edit. A fresh final binary will be rebuilt.
  The final mixed broad outcome and subsequent focused checks are recorded below.
- Actual `build-preview` probe uses the main WebView's real Tauri IPC, an isolated
  daemon's original public connection, npm/Vite, immutable capture/publication,
  actual WebKit contract input, game-only red/green PNGs, navigation/IPC isolation
  and detach/listener teardown. Final evidence directory:
  `/private/var/folders/2t/pyhzy35x5x9_fh0f10tl7vjm0000gn/T/cadre-native-game-PFIFgI`.
  Portable [build result](native-build-result.json), [before input](native-built-red.png)
  and [after input](native-built-green.png) were retained; both images inspected.
- The first actual Vite build succeeded but did not load its game contract:
  Vite's default absolute `/assets/...` URL is outside the existing private
  serving path. That failed attempt remains in
  `/tmp/g17-built-preview-actual-native-first.log`. The project fixture now
  configures `base: './'`; subsequent build/player probes pass. This is a fixture
  configuration correction and documented product limit, not a server bypass or
  a promise to rewrite arbitrary exports. No server security code changed.

## Native guard falsification

Nine independent native guard removals each produced an actual failed assertion:
changed manifest/lock/tool quote; native admission; writer fence through capture;
cancellation/finalization ordering; dropped publication cleanup; publication expiry;
changed-player refusal; unsuccessful build exit; shared diagnostic budget. Restored
focused suite:77passed/0failed/1explicit installed-Vite ignore. The installed Vite
case was separately executed and passed. Portable [mutation receipt](native-guard-falsification.json)
records each test and result; local logs retain complete failures.

The initial writer-fence mutation exposed a test harness issue: its assertion ran
before releasing a blocking capture barrier, stranding teardown. Only that test's
own process was terminated; source restored in finally. The regression now always
releases the barrier and settles the worker before asserting. That invalid attempt
is excluded; the subsequent writer-fence removal produced a real assertion failure.

## Frontend review and evidence


Frontend and browser checks were completed in the shared `zero-built-web-preview` worktree. Root owned native implementation and durable docs. No Cargo processes were launched by this lane. Browser lease was granted after G27; root supplied fresh immutable CLI for the focused and full runs.

Implemented: exact host build slot API (`host.build` source only; poll/cancel/finish `{}` only), one-use main-IPC execution after complete host gesture quote, 60-second total quote expiry, original runtime/scope custody, visibility/pagehide/context/permission invalidation, strict status/capture/UUID validation, no execution retries, retained published cancellation receipt for lost finish responses. Plugin UI adds explicit build/cancel, bounded diagnostics as text, source eligibility checks and late-result cleanup; current frozen player survives prepublication failure. Relative asset URL requirement and Vite `base: './'` hint shown. Host warning names owner access, file/network effects, no sandbox, lifecycle hooks and script installs/downloads.

Checks: focused host61 initially then final68/68 (bridge36, existing bridge19, dialog13), plugin52/52 (controller8 + integration20 + runtime24), full monorepo typecheck (including client and Go vet), strict standalone plugin TypeScript, ESLint,331-file doc links and plugin package build passed. Production client build passed four times; final regeneration includes publication-boundary copy/state refinement and the screenshot-found build approval note fix (Vite13.57s). Full ESLint and331-file doc links also passed again after source freeze; final monorepo typecheck passed, including client and Go vet. Latest logs `/tmp/g17-host-build-final.log`, `/tmp/g17-plugin-build-final.log`, `/tmp/g17-monorepo-typecheck.log`, `/tmp/g17-plugin-typecheck-final.log`, `/tmp/g17-frontend-lint-final.log`, `/tmp/g17-production-client-build-final.log`. Focused temporary Vitest `.mts` config disables globalSetup with root's explicit approval: this is host-only proof, not full daemon/client coverage. Initial runner failed before tests due external config CJS extension, then missing built TS workspace dependencies; repaired by .mts plus dependency builds. Later added boundary test initially failed typecheck because it intentionally returned undefined from a string getter; injection now explicitly simulates malformed runtime. First relative URL hint had an apostrophe parse error caught by plugin suite, corrected with HTML entities.

Independent review route: bounded Claude attempts failed503/no available accounts; fresh inline Codex review `/tmp/g17-frontend-codex-review.log` gave three findings.

1. Confirmed P1: common poll/finish authority assertion and early locality failure did not immediately invalidate owner. Now cancellation happens before rejection; losing and restoring runtime authority without watchers cannot finish old work.
2. Confirmed P2: finish dropped consumed token custody before frame received reply. Now per-frame published receipt retains original token/runtime/identity for cancel/disposal until next explicit build. Cancellation also stops matching native frame. Self-review caught an additional race: a pending old cancel could read a newly published slot after await; both old slots are captured before suspension.
3. Rejected as a reachable production security defect: a getter returning undefined violates `PluginHostRuntime.currentContextId?(): string`; actual active context is always string. Retained stricter fail-closed comparison as defensive hardening against malformed runtime and labelled the test accordingly. No claim of demonstrated production context-clearing exploit.

Falsification: removing frozen-capture equality check failed its focused test, then restored green. Independently removing observed-authority cancellation, published receipt registration, and malformed-context fail-closed comparison each failed its targeted regression (`/tmp/g17-mutant-observed-authority.log`, `-published-custody.log`, `-missing-context.log`), then restored66/66. A fresh follow-up Codex pass (`/tmp/g17-frontend-followup-review.log`) confirmed a fourth boundary bug: finish validation rejected previous/foreign run IDs but its unconditional cleanup then stopped that returned ID. Removed unvalidated ID stops; rejected completions cancel the original native build token, whose publication custody owns any newly published run. Two new regressions preserve the old frame on malformed previous/foreign IDs. Running these against the exact prior bridge snapshot failed both; restoring final source passed68/68 (`/tmp/g17-mutant-malformed-finish.log`).

Browser tests prepared and focused6/6 passed twice (20.0s then13.5s): packaged frame explicit build approval and frozen publication at dark/light, complete long script beyond old2KiB generic truncation, untrusted output text, and390px cancellation preserving old player. Five screenshot paths from new workflows, all viewed twice. Browser lease granted after G27; broad and isolated timing outcomes are recorded below (`/tmp/g17-browser-full.log`). Native diagnostics retain the first64KiB, so the UI indicator was corrected from earlier-output wording to neutral output-truncated and verified. Publication boundary copy/state now distinguishes prepublication cancellation (old frozen player remains) from failure/cancellation after finish starts (old player may already have been replaced); recovery explicitly offers reopening the tab or starting another explicit build. Testing the exact prior panel snapshot against the new publication-wording regression failed as expected (`/tmp/g17-mutant-publication-wording.log`); restored final source passed52/52 plugin cases. Manifest and package version now use final reserved0.1.6; final exact prerequisites and version values are recorded below; the committed-HEAD release guard is run before publication.

Browser first focused pass:6/6 passed on port3197 with two workers and root-provided fresh immutable CLI `/tmp/g17-built-preview-cadre-final` (SHA256 `257893ae8b838ef8794a66ee5af68c0ab0dbbd76d3703f52ca683e9c0fd66c52`). Inspected all five new PNGs. Screenshot inspection found a build dialog footer accidentally using web-address gesture wording. Added explicit build-note assertion, observed prior dialog fail1/13 (`/tmp/g17-mutant-build-approval-note.log`), and changed only build approval note to explain that each build needs approval scoped to the displayed project/command/script. Restored focused68/68 and full ESLint passed; final production rebuild passed (Vite13.57s), second focused browser6/6 passed (13.5s), and all five regenerated screenshots were viewed. Broad outcome is recorded below. This footer change postdates root's full client run (8251passed/32skipped across563files plus11native artifact tests); focused verification covers the copy adjustment.

Coverage boundary: Playwright Game Preview cases use the packaged sandboxed frame and real host approval UI against scenario runtime/native shims; build completion/revisions are controlled by the fixture. They prove browser bridge/presentation behavior, not package-manager execution or native WebKit attachment. Root owns separate real native Build→IPC→frozen capture→WebKit proof. Broad, screenshot-config and final metadata outcomes are recorded below.

Preserved broad failure: `plugin-git-panel.spec.ts:129` “claude change rows open their own diff” timed out waiting a native change row. Original trace, screenshot and error context preserved under `/tmp/g17-browser-original-failures/plugin-git-panel-Git-rows--8f4ff-ge-rows-open-their-own-diff-chromium/`. Inspected screenshot has summary closed and accessible button “Show the chat summary”; trace call `ufik@30110` at line133 returned false from `summary.isVisible()`, so the conditional setup skipped opening it before the button appeared. Exact-base comparison against93bd34d6 shows no diff in this test or scenario registry. This suggests a setup timing race; no proven baseline/flaky cause is claimed. Complete affected-spec retry is recorded below; G17 six cases passed within the broad run.

Broad terminal: `/tmp/g17-browser-full.log`, exit1,1138passed/5skipped/3did-not-run/1failed in19.5m. Sole failure was Git-summary setup timeout above; two subsequent serial cases plus dependent timing project did not run. G17six all passed. No full-suite-green claim. Browser/Vite3197 stopped and lease released to root/G27. All five broad-generated G17 interaction PNGs viewed again and copied into `docs/reviews/built-web-preview/` under their descriptive filenames; no unrelated screenshots copied. Final metadata and subsequent checks follow below.

Final exact prerequisite readback: coreHEAD `abc7c47cbab4dd9b90a5a3624b19237cc6f7c1fe` (core#1643), pluginHEAD `32a555fa36de27e8d83ad077a22edcb2d460d257` (plugin#67). Own Game Preview manifest/package0.1.6 both preserved above exact prerequisite manifest0.1.5. Root production package/client build, ESLint and332-file doclinks passed after FF. Root supplied final freshly rebuilt mechanically checked CLI `/tmp/g17-built-preview-cadre-release-016`; independently read SHA256 `d4fb28368db888fa6196a5f706afc13abfd20eff0abc12c6a2d4b037aa051a83`.

Complete affected Git spec rerun against finalbase/freshCLI:17/17passed in23.7s (`/tmp/g17-browser-git-recheck.log`), including the original failed case and both serial cases not run in broad. Test/registry/SessionPanel and plugin git-panel have zero diff against exactabc7/32a5. The original broad run remains red and preserved. Observed failure was nondeterministic in these runs and its trace identified an immediate visibility check before the summary button appeared; no claim that a Git source defect was fixed, and no unrelated Git code/test edits made. Final G17, screenshot and isolated timing outcomes follow.

FINAL frontend/browser completion after corrected exactbase: G17focused6/6passed13.6s (`/tmp/g17-browser-focused-final-base.log`); all five regenerated interaction PNGs SHA256-identical to already inspected durable copies. Required standard `pnpm --filter @cadre/client screenshots --grep 'captures buddy-game-preview'` passed2/2 in7.0s (`/tmp/g17-browser-standard-screenshots.log`); both generated scenario PNGs viewed, fully rendered supported/unavailable state. Kept these generic scenario captures generated, and only the five requested interaction PNGs are copied into durable docs.

Isolated timing after root explicitly confirmed CPU/native idle: standard timing project with `--no-deps`, one worker passed1/1 in22.4s (`/tmp/g17-browser-isolated-timing.log`). Measured10.8ms/title frame against30ms ceiling; no single-digit performance claim. Browser3197 stopped. Both core/plugin `git diff --check` passed. Frontend source frozen; no Cargo or further package builds from this lane. The official exact-base version checker reads committed HEAD; root runs that release guard after committing and records its result before publication.

## Final metadata and native boundary

Exact prerequisite integration: core `abc7c47cbab4dd9b90a5a3624b19237cc6f7c1fe`
(#1643), plugin `32a555fa36de27e8d83ad077a22edcb2d460d257` (#67).
Only prerequisite release metadata changed; native source bytes and own edits
were mechanically preserved. Candidate Game Preview0.1.6 exceeds parent0.1.5.
After integration, package/client production build, ESLint and332-file doclinks
passed. A first release-check invocation used the plugin directory instead of
core root (the script appends `plugins/`), producing ENOENT before checking a
version. This invocation is excluded. After committing the plugin, the exact
parent committed-HEAD guard passed:1changed package, every version raised.

The first final CLI rebuild encountered cross-worktree dependency artifacts:
compiler reported missing protocol/adapter/daemon symbols that were present in
this source tree. Preserved `/tmp/g17-release-cli-final.log`; no source fix was
made. Narrow cleaning those three package artifacts and rebuilding passed in
37.98s. Final immutable CLI `/tmp/g17-built-preview-cadre-release-016`, SHA256
`d4fb28368db888fa6196a5f706afc13abfd20eff0abc12c6a2d4b037aa051a83`;
mechanical Rust-source recency check was silent. No concurrent Cargo ran.

Final exact-parent full client passed8,251/32explicit skips across563files,
plus11native artifact checks, including the approval-footer correction. Actual
native main IPC→npm/Vite build→frozen publication→WebKit input, game-only PNG,
navigation/isolation and teardown passed again with that CLI. Final fixture:
`/private/var/folders/2t/pyhzy35x5x9_fh0f10tl7vjm0000gn/T/cadre-native-game-1CYNfh`.
Portable result/red/green PNGs above were refreshed from that run and inspected.
Earlier full Rust/lint results apply to unchanged runtime source; the test-only
lexical-lock correction separately passed its regression and both lint floors.

Inspected interaction images: [light approval](game-preview-build-approval-light.png),
[dark approval](game-preview-build-approval-dark.png),
[light completed build](game-preview-built-light.png),
[dark completed build](game-preview-built-dark.png), and
[narrow cancellation](game-preview-building-narrow.png).

## Product and evidence boundaries

No whole-stack integration, Windows/Linux preview, physical-device or production
inference claim follows from this change. Browser scenarios use controlled
runtime/native shims; the separate native probe supplies actual build/WebKit
proof. Hidden playtests, general engines and hot reload remain missing. G17 stays
partial; G09 is deferred and OAuth excluded. PRs remain unmerged with no auto-merge.

Final artifact self-review was followed by a fresh independent inline review:
Claude timed out45s; fresh Codex returned no concrete defects in the supplied
final evidence/PR text and late footer/test-scoping diff. That pass ran no tests
and does not establish callers outside its supplied artifacts. All prior findings
and the one rejected production hypothesis are triaged above.
