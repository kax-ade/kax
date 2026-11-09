# Rewind integration review, November 9, 2026

The implementer reviewed the integrated sources first. Fresh inline Codex CLI
sessions then reviewed native recovery and client behavior because Claude was
unavailable. Reviewers received source and diff text only and ran no commands.

All seven initial findings were checked against the actual callers:

- Confirmed: a zero-context continuation lost its source account pin because it
  has no native resume/fork arguments. A daemon-only source identity now carries
  the CADRE account pin through the bridge, independently of native arguments.
- Confirmed: final recovery could replace an already established native thread
  ID while stopping. The final read must preserve that ID and its native args.
  An originally unknown ID may still settle while the native pump drains.
- Confirmed: failed resume persistence could restore a concurrently discarded
  recovery. Resume now holds the same per-source gate as rewind and discard.
- Confirmed: metadata checks did not bound reads of concurrently growing files.
  Transcript and media reads now stop after one overflow byte. Media accounting
  charges actual bytes, including rejected reads, against the remaining budget.
- Confirmed: a failed or cancelled preflight left a reference that could later
  stop the original automatically. References start explicitly undispatched,
  dispatch is marked only after persistence and lifetime checks, and reopening
  an undispatched reference requires another explicit confirmation.
- Confirmed: uncertain recovered sends could repeat accepted input after reload.
  The daemon has no input-ID deduplication, so same-ID retries cannot fix this.
  The draft blocks sending until the user inspects the created chat and marks
  delivery or explicitly prepares a possible resend. Uncertain continuation
  reservations, which have not sent input yet, retain their idempotent retry.
- Confirmed and retained: referenced-image authorization and opening are separate
  pathname operations. The shared authorizer documents exactly this existing
  check-then-use boundary (`cadre-fs/src/authorizer.rs`, module documentation).
  A writer capable of replacing a granted ancestor with a link can redirect a
  read; a read-only API role cannot perform the swap itself. This is not rejected
  as a false positive or represented as fixed by metadata or byte limits. Object
  containment requires a separate descriptor-based authorization design. The
  user-facing known limitations record the inherited boundary explicitly.

Disabling the three daemon guards produced 24 passes and three failures: first
prompt account source, native identity replacement, and failed-resume/discard
recovery resurrection. Disabling bridge source inheritance selected account B
instead of the original A and failed the real bridge test. Removing actual read
limits produced 867 adapter passes, two failures and two ignored cases. Before
mutation the focused rewind suite passed all 27 cases; restored verification
and follow-up review are recorded in the final PR description.

The initial UI regression run had 13 passes and three failures. Two failures
proved the reviewed defects; the third exposed a test spy on Storage.prototype
that did not reach this Node setup's plain storage object. Spying on the actual
storage object verifies refusal. The corrected focused suite passed 16 cases.
Additional confirmation, reservation retry and explicit resend cases were then
added. Japanese keys missing after main integration were added after typecheck
identified the catalog mismatch.

The initial native test check found an integrated VendorTranscripts constructor
that predated provider accounts; the fixture now uses its default constructor.
No credentials, paid inference or real provider chats were used.

The follow-up native review found no further concrete defects. The follow-up
client review found three additional issues, all confirmed:

- The resolved target and pending input marker were not awaited before sending.
  A crash could therefore restore an idle draft after accepted input. Recovered
  sends now await successful persistence and recheck lifetime, context, connection,
  target and cursor before dispatch. Old input correlation survives preparation
  and storage waits until sendInput synchronously installs the next correlation.
- Leaving a workspace could strand an in-flight draft with submittedText. The
  actual switchContext path disconnects first; disconnect/reconnect now moves
  pending recovered input into reconciliation. The active-context event guard
  remains necessary and is preserved. A late exact acknowledgement can resolve
  uncertainty without sending anything again.
- A late reply to a deferred continuation reservation carried its uncertainty
  into a known target even though no input had been sent. Lifecycle/list discovery
  now clears reservation uncertainty. A duplicate creation for a known target
  cannot erase an already pending recovered send.

Four regressions failed before those fixes (26 passed). Expanded UI/controller
and provider-fork coverage then passed all 72 cases. Six real browser cases
passed at mobile and desktop widths, including uncertain-input reconciliation;
the fresh dark mobile and light desktop screenshots were inspected for readable
controls and overflow. Typechecking found four new fixture cleanup calls to an
optional dispose method; those calls now use optional chaining.

Subsequent fresh client reviews found four further defects, all confirmed:

- Clearing old input correlation when preparing a resend lost late acceptance.
  The old ID now survives until actual dispatch. An exact late acknowledgement
  advances the cursor and cancels a resend still waiting on durable storage.
- Acceptance before recovery hydration lost the next recovered prompt. A durable
  acceptedInput flag now delays cursor/text advancement until recovery is loaded.
- Recovery loading shared the send/discard busy state and could invalidate its
  own effect before clearing it. Separate recovering state unlocks the hydrated
  draft even when another reply supplies recovery first.
- Acceptance during attachment staging could write the old pending marker onto
  the next input and lock it indefinitely. The operation and cursor are checked
  before that marker is written, as well as after persistence before dispatch.

The first three corrections had five failing regressions (34 passed). The last
staging regression also failed with its guard removed after correcting the test
to await staging completion. Restoring all guards passed 78 focused UI/controller
and provider-fork cases across five files. The earlier six browser cases and
screenshots predate these final corrections; final integrated results follow in
the PR description. All findings above were confirmed.

The final correction review proposed another issue: replacing the operation
under the same draft key while persistence waits could evade the later cursor
check. Rejected against production callers: RewindDialog.apply constructs the
key from FORK_DRAFT_PREFIX + "rewind:" + the operation's fresh requestId UUID.
All later updates preserve that operation. A different operation gets a different
key; no caller replaces its requestId under an existing key. This hypothesis
requires an artificial store mutation absent from the actual workflow. The
reviewer was not given that dialog caller in the correction-only material.

Current-main integration adds the reviewed Library feature and pins reachable
plugin main 0ccea812. Regeneration measured 649 definitions and 706 Rust types.
The full workspace typecheck exposed an older transport omission: reply terminal
commands without sessionId reached the session-scoped default. All six reply
terminal commands are now refused by the pool, matching the documented local-only
contract. A known-remote-session regression failed before the fix; all 60 transport
cases then passed. An initial review handoff rendered the diff as a PowerShell
array placeholder; that review is not implementation evidence. The corrected
handoff included the actual diff and current sources.

That integration review confirmed one further delivery defect: a session-wide
send failure from another pane with identical text could clear a recovered input's
pending marker. Single-input failures now retain clientMsgId at transport refusal
and correlated daemon refusal. Recovered drafts require exact message identity
as well as text before unlocking. Aggregate notices omit that identity. Three
regressions failed before the fix; restored focused coverage passed 82 cases.
The independent correction review found no further concrete defect in the pasted
hunks and source. Neither review ran commands or tests.

Final Windows validation passed 5,237 native cases with the real relay (59 ignored),
all three lint floors including Tauri Clippy, workspace typecheck, production and
desktop development builds, and notices. The final focused suite passed 82 cases;
three client files affected by failure-shape expectations/revision timing passed
117 cases on rerun. All six final rewind browser cases passed and their refreshed
mobile/desktop screenshots were inspected. The full browser run had 1,198 passes,
one readiness timeout, one skip and one unrun timing case. Explicit affected-file
rerun passed 27 with one intentional skip, including both timeout and unrun cases.

The broad aggregates remain red: the package run had 22 successful commands and
five Windows/plugin failures; Go/Postgres retained the Windows loadgen zero-median
assertion; client had 8,339 passes, three failures and 32 skips plus a macOS helper
parse error. The three client failures were revision timing during the prior
integration commit and two exact failure-shape expectations, covered by the 117-
case rerun. Documentation retains 146 CRLF anchor-parser false failures. These
results are not described as green aggregate runs or as macOS runtime validation.
