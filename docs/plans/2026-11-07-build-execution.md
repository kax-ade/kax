# Durable coordinated build execution

Source audited at Gear Zero desktop `39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`:
`docs/product/builds-live.md`, `docs/harness-runtime.md`, director setup, workers,
journal, wrap reserve and wake scheduling. Implement independently in Rust/TypeScript.

Base: core coordinator `9576bec46f420bd59db1e5a16cafff001f589be0` (#1617), including
native custody #1615 and durable journal #1607; plugin coordinator
`23b216b0df46adaad581375e458f0d7980eed954` (#45), including build flows #38.

## Execution contract

The existing Game Build plugin gets a project-scoped Run editor and daemon service. Its library
and prepared unsent chats retain their existing workflow. A local owner explicitly starts a real
build with a frozen work request, provider/model, total active-time ceiling, wrap reserve, parallel
worker limit and owner-selected check commands (program/argv, never interpolated shell). The
start UI discloses model usage, ordinary owner OS access and automatic landing consent. G09 is
deferred: a private Git worktree is not an OS sandbox. OAuth and public/paid APIs are outside this
service.

Admission reserves the shared OS-user-wide build-custody authority before creating any worktree
or native process. Exact operation retries return the existing run and cannot start another one.
A second build or coordinator cannot take the same project. Every launch has a durable UUID,
worktree/turn identity and dispatch intent before native spawn or input; ambiguous acceptance
holds the run and is never automatically replayed. Ordinary manager role, provider, spawn and
permission gates remain in force. No unattended approval or bypass mode is added.

The lead plans in a separate retained worktree. Its bounded JSON proposal names required outcomes
and up to sixteen named work parts with explicit relative file/directory ownership. The owner
reviews and accepts the immutable plan before workers start. Acceptance waits do not spend active
time. Ownership must be disjoint; tracked changed paths, including renames/deletions and dirty
paths, must fit the admitted seam before integration. This is an integration check, not a claim
that agents cannot access other paths. Unnamed/ambiguous parts fail closed.

A daemon-owned scheduler launches real Claude/Codex worker sessions up to the reviewed ceiling.
Workers fork an exact integration commit, commit their work, and are stopped with observed native
exit before checkpoint or integration. The lead never writes into the integration checkout while
it is merged or checked. Completed work has durable before/after refs. Sequential merges retain
both parents; conflicting or ownership-violating work remains in its private worktree and is
reported, never silently dropped. Typed blockers pause only after independent admitted work has
settled. Explicit repair/review and resume retain the run, its acceptance and remaining budget.

A union of active monotonic intervals counts parallel work once. The runtime samples and persists
it; periods where all activity awaits approval, a known provider reset or another explicit
prerequisite are inactive. Waiting by itself grants no new permission. Suspend, stop and uncertain
native settlement retain custody. Tick admission, per-job timeouts and a hard active deadline
bound the runtime; entering wrap-up stops new worker launches. Wrap up keeps completed work and
uses the reserve for integration/check/close. A duration run does not invent extra model turns
merely to spend time; it can rest until its working window ends. A goal run can close once every
configured acceptance check passes, with the limits of those checks disclosed.

Check processes run only the frozen owner-selected argv against a committed integration copy,
with bounded time/output, an owned process group and observed settlement. A check cannot select
another command through agent output. Evidence pins exact commit, command, exit status and output
hash; a changed HEAD/index/tracked tree invalidates it. Source-specific visual judges, target
scores and physical-phone performance remain unmeasured unless separately observed. Passing a
unit/build command is described as exactly that, not as proven gameplay.

The first and latest passing revisions retain immutable refs. Landing uses explicit start consent,
a fresh source/destination/branch check and the existing guarded fast-forward transaction, after
all attributed writers have settled. Dirty or diverged user work is preserved and blocks landing;
there is no force reset, cleanup or automatic conflict edit in the user's checkout. A later failing
candidate cannot erase a retained passing revision. Stopped, failed, incomplete, checked and
actually landed outcomes remain distinct. A new CheckedAndLanded journal outcome is available only to
this runtime after measured checks and observed guarded landing; the journal alone proves neither.

Stop immediately prevents new admissions, stops all attributed native/check processes and leaves
a paused run with finished work retained. Resume of a clean pause preserves time and acceptance,
starts a fresh attributed lead turn from the durable digest and never resends a previous input.
Service disable asks the same stop path. Disconnect alone does not silently cancel a run the owner
explicitly started for unattended execution; every subsequent native launch/landing rechecks
current local ownership, plugin enablement and admitted root identity.

After restart an exclusive authority lock proves there is no second live scheduler, not that old
agent descendants have exited. Interrupted work is held for explicit local-owner manual process
reconciliation. Uncertain active time is charged conservatively through the original ceiling;
it is not turned into fresh spendable time. Previously verified exact revisions stay available for
explicit guarded recovery. A clean paused record can transfer runtime generation after its exact
recorded writers are reconciled. Corrupt/oversized/newer storage never becomes an empty run list.

## Verification

Meaningful regressions must fail when their guard is removed: operation retry, cross-project
custody, launch-before-durable-intent, uncertain input replay, parallel ceiling, union clock/wait
exclusion, stop/late launch races, seam escape and overlapping ownership, exact-head health,
failed-later preservation, stale/dirty/diverged landing, stop settlement failure and interrupted
recovery without budget restoration. Fake native adapters verify lifecycle admission; real Git
repositories and real bounded check children verify integration/health/landing. No charged vendor
request is needed for tests, and fake evidence is labelled.

The plugin uses the actual frame/host bridge with a clearly identified daemon fixture for browser
flows. Inspect wide/narrow rendered screenshots and exercise plan review, running/stop/resume,
wrap/wait/recovery and checked-versus-landed states. Run repository suites/lints with a current
binary and real relay/database. Coordinate the single native target and browser slots; never
replace source maps or mutate other worktrees to make builds pass.

Self-review precedes an independent inline Claude review (fresh Codex only when Claude is
unavailable), with every finding verified and recorded. Publish paired reviewed draft PRs with
an exact plugin pin. No merge or auto-merge; root owns #1580.

## Independent contract review and triage

Claude CLI returned HTTP 503, “No available accounts.” A fresh Codex CLI reviewed only this inline
contract, without tools/files. Eleven findings were triaged before completing the scheduler:

1. **Confirmed wording gap, isolation extension rejected:** settlement means the existing native
   adapter's observed managed-writer receipt and the check runner's owned process group, with PID
   identity held unreaped through group termination. Unknown managed settlement holds custody.
   Deliberately escaped/unmanaged descendants are outside those receipts; owner OS access and G09
   deferral remain explicit. A complete OS descendant-isolation guarantee would contradict the
   authorized security model. Real adversarial process tests bound the claims actually tested.
2. **Confirmed:** stopping, held/recovery-required and clean paused are distinct. A failed stop
   never enables Resume, integration, checks or landing. Disable retains settlement machinery.
3. **Confirmed:** integration/check/landing each persist an operation intent and exact expected
   before/source/destination/branch before side effects. Crash recovery observes actual Git facts
   against that intent; ambiguity holds the record, and no mutation is automatically replayed.
4. **Confirmed:** a goal closes complete only after every accepted required part is integrated,
   no required blocker remains and a nonempty frozen check set passes. Baseline passing checks
   never complete unfinished parts. A user wrap can retain/land checked partial work but records
   incomplete outcomes, never a goal victory.
5. **Confirmed:** a passing revision means one complete successful bundle for one exact commit
   and the immutable command configuration. First/latest retained refs name complete bundles.
   Landing and delivered metadata bind to the selected bundle, not unrelated individual results.
6. **Confirmed:** no new worker starts at `totalMs - wrapMs`, after Stop/Wrap, or once generation
   or current authorization changes. Native input rechecks the cancellation boundary after spawn.
   Only all-idle, all-settled or all-native-waiting intervals can stop the union clock; unknown
   activity counts active. Termination time counts and may exceed the ceiling; that overrun is
   retained, not truncated. A reserve allocates time but cannot guarantee successful settlement.
7. **Confirmed:** each complete check bundle starts in a new worktree of the exact committed
   candidate. No stale ignored/untracked artifacts are reused. Each command uses its own fresh copy; generated outputs do not feed later commands, and
   tracked changes invalidate that command's evidence. Programs, installed packages,
   environment, OS and external dependencies remain mutable inputs: the claim is that these
   configured commands passed on this fresh copy, not timeless hermetic reproducibility.
8. **Confirmed:** the integration worktree is written only by the serialized daemon merge lane.
   Lead and repair edits have separate attributed worktrees and undergo the same stop/checkpoint,
   changed-path and merge admission as workers. Any integrated revision invalidates old evidence
   for that new revision; previously passing exact revisions remain retained.
9. **Confirmed:** ownership uses normalized exact relative Git paths or directory prefixes ending
   `/`, with no traversal, glob syntax, `.git`, control characters or backslashes. Prefix/file
   collisions are refused conservatively, including case-folded aliases. Both old and new rename
   paths are examined with rename detection disabled; uncommitted/untracked work blocks admission.
   Gitlinks/nested repositories remain unsupported as in the underlying coordinator.
10. **Confirmed:** per-run cancellation/generation is checked at native spawn, again before input,
    at merge/check admission and immediately before landing's guarded transaction. Control flags
    are visible while an asynchronous launch holds the serial record guard. Generation transfer
    is unavailable while any previous dispatch/settlement remains unresolved.
11. **Confirmed evidence boundary:** fake adapters demonstrate scheduler admission only; real Git
    and bounded/adversarial check children demonstrate their own paths. Vendor-native lifecycle,
    provider waiting and unattended restart behavior are not called certified without separate
    observed tests. Browser doubles and screenshots establish UI/frame behavior only.

## Implementation clarifications

- Native events provide running/requires-action/idle/error; no structured reset/prerequisite API
  was found. Owner-plan, all-native approval and explicit repair waits are typed. Unknown provider
  errors hold custody rather than guessing reset times or claiming automatic wake behavior.
- Known merge conflicts use explicit owner repair in the retained integration checkout. Accepting
  the exact two-parent merge verifies original source/destination and seam; no native lead writes
  the daemon lane, and no automatic reset/replay occurs. A clean conflict pause can be adopted.
- The complete plan is bounded to 16 KiB so a fresh lead can receive all required outcomes within
  its native input bound. The digest summarizes command evidence without embedding output blobs.
- Model-facing execution service tools are read-only. Every owner mutation is restricted to the
  execution editor, whose host bridge asks its own confirmation before forwarding.

## Independent implementation review and triage

Claude's inline code review could not complete: an isolated settings invocation reported not
logged in, and the configured invocation timed out twice without an answer. A fresh Codex CLI
reviewed the complete inline runtime, journal/coordinator context, plugin and host bridge. Its
ranked list is retained at `/tmp/cadre-g14-code-codex-final.md` during development. Eleven findings
were checked against source; all identified real defects, with one triggering detail corrected:
manager exclusive worktree acquisition refuses rather than waits, while project locks and Git
preflight still provide reachable asynchronous gaps. These are the resulting fixes:

1. Manual landing reserves the run's actor slot; Stop cannot declare a clean pause while it is
   pending. Both the execution preflight and the prepared reference transaction recheck current
   phase, Stop, authorization generation and the original remaining time immediately before Git
   mutates the checkout. An interrupted admitted landing retains its intent for explicit recovery.
2. The preview ticket must name the exact original accepted destination SHA/branch and checked
   source. A new owner branch at the same SHA never becomes an implicitly accepted destination.
3. Check evidence compares the exact index plus actual tracked file/symlink bytes and modes,
   independently of assume-unchanged, skip-worktree, fsmonitor or Git's stat cache. Inspection has
   file/time bounds and fails closed if content cannot be observed.
4. Check spawn resamples cancellation and the absolute remaining ceiling after awaited Git and
   tracked-file preflight. An empty-repository barrier regression distinguishes a refused spawn
   from a missing executable's spawn error.
5. Native launch holds an admission read lease through exact input acceptance; Stop/Wrap acceptance
   takes its write lease, and admission refreshes control after asynchronous authorization. Stop
   also publishes cancellation before waiting, preserving its prompt cutoff.
6. Stop/conflict settlement resumes a journal that was waiting before measuring shutdown, then
   charges that interval before pausing. Approval waits never restore time spent settling writers.
7. Startup retains Conflict/Paused only if matching custody is actually a clean pause. A conflict
   interrupted before settlement exposes recovery/abandonment instead of unusable repair controls.
8. Abandonment completes fallible Git inspection before releasing journal custody. An already
   abandoned journal can finish execution-record publication on retry; startup also observes a
   closed journal without replaying its side effects.
9. An empty Build reservation may pause before first dispatch and retain measured preparation
   time; this grants no native launch or permission. Resume retains that spending.
10. Stop/Wrap are monotone run controls and accept a current run despite stale clock revisions.
    Plan acceptance, resume, landing and reconciliation still require their exact reviewed record.
11. New build clears the previous operation identity and acceptance even when settings are unchanged.
    The UI regression was falsified by removing that guard, then restored and passed.

Verification of the newly added native regressions and follow-up review remain pending until the
shared native target is available; no draft is published before those complete.

The fresh inline follow-up review (`/tmp/cadre-g14-fixes-review.md`) found five residual defects;
each was confirmed against source and fixed before native verification:

1. Empty Build pauses now satisfy the global lead-receipt invariant, and their Resume returns to
   Reserved until the first lead is durably attributed. Preparation spending remains retained.
2. Wrap rejects both an accepted Stop control and the Stopping phase; only explicit Resume can
   clear Stop. A delayed Wrap confirmation cannot replace a pending pause.
3. Startup reconciles a closed journal against the coordinator's durable applied landing ticket,
   matching exact integration identity, source, destination and branch. It publishes the landed
   fact without replaying Git; missing evidence remains an error rather than an invented receipt.
4. Cancellation before check entry uses the same settled/no-process cancellation outcome as
   cancellation after preflight, allowing clean Stop settlement without consuming unused budget.
5. Race regressions use per-root, test-only barriers at the actual Git status calls. Production
   Git continues disabling hooks/fsmonitor, and tests no longer depend on a disabled hook firing.

A third fresh inline Codex pass (`/tmp/cadre-g14-final-fixes-review.md`) confirmed those five
reported fixes and found two additional defects, both source-confirmed:

- Stop acceptance can overlap the scheduler's ReadyToLand exit. Actor retirement now shares the
  admission write lease with controls: it retains its slot and loops to settlement if Stop was
  already accepted; a later Stop observes the retired slot and starts its own settlement actor.
  A deterministic regression covers both sides of that handoff.
- Test barrier keys now canonicalize both registration and lookup, including macOS `/tmp` aliases.
  The landing race tests therefore meet the same root identity as the retained execution record.

The focused independent retirement review (`/tmp/cadre-g14-retirement-review.md`) identified one
confirmed residual: a late scheduler publication could replace Stopping with ReadyToLand while
retaining Stop. Retirement now recognizes Stop in every unsettled phase, including ReadyToLand
and Conflict. The regression also simulates a late ReadyToLand publication before retirement.

The coherent final state-machine review (`/tmp/cadre-g14-state-machine-review.md`) found two
confirmed interactions that were then corrected:

- A real merge conflict racing Stop must keep its repair route. Conflict settlement retains the
  Conflict phase with clean paused custody; retirement recognizes that as settled even when Stop
  remains recorded. The real conflict/repair regression reconstructs this accepted-Stop state and
  verifies exact parent/seam-checked resolution remains available.
- Wrap with complete but failing command evidence could cycle between Waiting and WrappingUp.
  It now settles into a clean pause with its evidence and remaining ceiling retained, without
  rerunning checks. A focused regression requires that pause and unchanged evidence count.


The final coherent resume/clock review (`/tmp/cadre-g14-final-coherent-review.md`) found four
source-confirmed interactions, all corrected and independently falsified by removing each guard:

- Resume integrates retained Completed workers before starting its fresh lead, so their merge
  cannot invalidate that lead's reviewed base. Wrap preserves preparation/planning phase while
  draining this retained work.
- Resume preserves the journal's sticky Wrap cutoff; it may review existing work but cannot
  issue new workers or repairs after Wrap.
- Manual wrapped landing waits durably pause settled custody before retiring. Restart recognizes
  this as a clean recoverable pause and preserves measured spending.
- A deadline before first native dispatch charges measured Reserved preparation before closing,
  including validation when reading retained journal transitions.

A follow-up fresh review (`/tmp/cadre-g14-four-fixes-review.md`) confirmed a remaining asynchronous
Wrap interaction: its settlement stopped the permitted fresh lead on each loop. Wrap settlement
now preserves planning/review turns while retiring workers; Stop, cancellation and error settlement
still stops every attributed turn. The existing regression now keeps its review running across
multiple scheduler passes before signalling completion, and requires the same live identity.

Runtime retirement also explicitly releases its advisory lock when the final Store owner drops.
A safe descriptor-duplication regression keeps the same open-file description alive after that
drop and requires immediate fresh authority acquisition. This models an inherited descriptor
without unsafe post-fork operations in a threaded runner. The first attempted fork-based test
was rejected by the crate's unsafe-code prohibition and replaced before execution.


The focused fresh inline review of asynchronous Wrap settlement and lock ownership
(`/tmp/cadre-g14-wrap-lock-review.md`) returned no specific defects in the supplied artifacts.
Both new production guards were then independently disabled for their exact regression: the
fresh review changed Running to Failed under Wrap, and the retained descriptor prevented new
runtime authority acquisition. Both tests failed for those expected reasons; sources were restored.
Clippy's argument-count findings retain explicit admission/identity/cancellation fences with
function-scoped, reasoned allowances; lazy evaluation, cloned test reference and test-module
placement findings were corrected directly.


## Measured validation

- Final focused execution suite: 31 passed, including all reviewed race/retirement regressions.
- Full Rust workspace against the actual Go relay: 5,345 passed, zero failed, 51 ignored across
  172 targets (311.64 seconds). Workspace and Tauri rustfmt/Clippy with warnings denied passed;
  the console-process policy integration check passed.
- A normal CLI was built and copied for daemon-backed client/browser suites. The workspace suite
  rebuilt the shared debug executable, so its final independent copy is used for those reruns:
  SHA256 `003238553f98cb606793c67532e72c07b40809780a338054023dc7655002a35c`.
- Every non-client TypeScript package passed, including protocol/Go conformance and plugin suites.
  Execution plugin tests: 13 passed; acceptance and new-operation guards were each falsified.
- Full Go against real Postgres: 26 packages, 1,419 top-level passes and 33 explicit skips.
  Go lint, ESLint, client typecheck and all 323 Markdown link checks passed.
- The first full client run had 8,194 passes, 32 skips, and one hygiene failure because a temporary
  local Vite configuration was outside the typecheck include list. That helper was replaced before
  the complete rerun. The initial browser run exposed a missing local production dist (literal
  404 index); it was stopped, its evidence retained, and a full production client build passed
  before the standard suite was restarted. Neither setup issue was suppressed in product code.

The plugin draft is #61 at `def24c602432060b5b21bf83f259d285222d6a0c`, based exactly on #45.
The paired core draft pins that exact plugin commit. Drafts only; no merge or auto-merge.


The cleaned complete client rerun passed all 563 files: 8,195 tests passed, 32 skipped
(192.61 seconds). It used the final copied CLI above and the standard daemon/plugin global setup.
The production client build passed before restarting the standard full Playwright configuration;
the earlier missing-dist and temporary-config logs remain retained as initial-run evidence.


The complete standard Playwright run used the copied CLI and real global setup: 1,131 passed,
three failed, five explicitly skipped, and one dependent timing case did not run (19.0 minutes).
All three failures were the Store layout spec's broad exact-text title locator: Game Build now
legitimately repeats its package title as an action label. The title and card locators now anchor
to the accessible `View details for <name>` button; title-painting, action placement, bounds and
glyph assertions remain intact. All three failure artifact directories and the complete broad log
were retained under `/tmp/cadre-g14-standard-broad-failures` and
`/tmp/cadre-g14-standard-e2e-final.log`. A fresh independent inline review of the complete corrected
spec returned no specific defects. The whole Store spec then passed all six cases with the
standard configuration/global setup (6.2 seconds). This is a broad run with a focused correction,
not a claim that the complete broad suite was rerun clean. Both new execution cases passed
inside the broad run, and dark/light rendered PNGs were inspected.

The dependent timing case then passed separately using the standard configuration, timing
project and explicit `--no-deps`: one passed (22.4 seconds), 11.9 ms per title frame against
its 30 ms ceiling. No complete-broad-rerun claim is made.
