# Finished-build landing handoff

Exact baseline: core #1654 `1ba770cf4257894e0ce0a81423a14906e4410aa6`,
plugin #76 `d40e653a313137f6fe0c0d373c5e4055847aa5d8`.

## Source gap

Gear Zero `39ae325a11776b6606d2e3cee5d38a9e4f79f5a2` does not merge
independent nested Git histories: `snapshots.ts:589–674` deliberately converts
copied nested contents into a common deterministic file-bearing parent commit.
Cadre already retains one exact accepted conversion base and explicit first
landing. The missing behavior is `projects/build-merge.ts:145–155,198–248`:
a finished build that cannot land against newer game changes is handed to an
attributed merge thread, reused for the same build revision. Its later landing
is recognized by ancestry. Cadre's coordinator has isolated `thread.repair`, but
Game Build's separate authority has no corresponding handoff; `run.land` refuses
any change to its original accepted HEAD, leaving completed checked work aside.

## Finite behavior

The local owner may explicitly prepare a landing repair for a settled,
checked ready-to-land integration. The host confirms the exact run revision.
Every attributed native worker and scheduler must have settled; journal custody
must be cleanly paused in this runtime. The original named project branch must
still be the accepted branch, with a clean checkout, but its HEAD may have
advanced. No branch switch or dirty original is adopted. Existing nested owner
consent must still be current. First nested conversion approval remains separate.

A durable bounded handoff records operation ID, exact source integration and
checked commit, exact newer destination branch/commit, and retained repair
thread. The original accepted run request and original HEAD are immutable.
Retries use that same operation and source/destination; they cannot create a
second merge or silently refresh the target. A new handoff is allowed only after
the preceding one was accepted and freshly reviewed/checked. Capacity is bounded.

The existing coordinator creates a separate worktree at the exact destination
and prepares a no-commit two-parent merge of the checked build. Both clean
merges and conflicts remain there for the owner to inspect, resolve and commit.
This is an actual Git merge, not a refusal or placeholder. Project files/index/
HEAD are untouched. Existing directory/repository/ref identity checks and native
exclusive writer custody apply. A late admission callback rechecks local owner,
plugin generation, Stop, exact run/source/destination and operation identity
before the Git mutation. Git subprocesses remain bounded; no model is started
and no provider is charged by preparation or acceptance.

The UI shows both parents, the retained path, manual resolution instructions and
the distinction between the old checked source and an unchecked repair. It never
automatically starts an agent on conflicts. The owner separately accepts the
exact clean, committed two-parent result. Acceptance verifies both recorded
parents, native writer custody, clean index/worktree, no active Git operation,
no nested metadata or stale/replaced worktree, and current destination identity.
It checkpoints the repair, makes it the run's integration and clears prior lead
review. Prior check receipts remain attached to their original commits and do
not establish the new commit. Resume uses the original remaining budget for a
fresh attributed lead and all configured checks on the exact merged commit.
The newly accepted destination is the only permitted landing target. Landing
still requires a fresh exact check bundle and separate explicit owner action,
including first nested conversion consent. Original automatic-landing consent
never authorizes landing a repair against newly adopted owner work.

If the source already is an ancestor of the current named project HEAD, a
separate explicit read/verify action can record that delivery without replaying
Git mutation. It reports the observed project commit and exact delivered build
revision separately; this does not relabel a new merge as checked. Only settled
clean custody and current owner/root/ref facts may close that receipt.

## Failure boundary

Persist the handoff before creating or merging. Interruption retains the exact
operation, worktrees, refs and uncertainty. An interrupted coordinator merge is
never replayed; a preparing/recovery-required thread must be inspected manually.
No reset, clean, automatic crash recovery, ownership transfer or OS containment
is claimed. Restart requires the existing explicit old-runtime clean-pause
reconciliation. Pending/unaccepted repairs block Resume and landing; Stop reduces
work but cannot erase the handoff. Concurrent decisions are revision fenced.

## Evidence

Real disposable Git fixtures cover disjoint parallel landings and same-line
conflicts, exact parents, original unchanged until explicit landing, stale target/
source/refusal, replaced worktree, unset/dirty merge, lost owner/disable/Stop late
admission, idempotent operation and retained interrupted state. Checks on the old
source must not permit the repair to land. Fresh full checks and review then
permit guarded landing; ancestry receipt recognizes manual delivery. Falsify
meaningful guards then restore them green. Self-review precedes fresh inline
independent design/code review, with every finding triaged. Render wide/narrow
GUI cases; run full repository floors only under the coordinator's resource lease.

G09 remains deferred and OAuth excluded. No PR merge, auto-merge, registry
publication, paid provider request or production account mutation.

## Independent design review and triage

Self-review preceded a fresh inline Codex pass. It identified six gaps; every
finding was checked against the baseline source before acting.

1. The proposed unguarded ref-update defect is rejected as an implementation
   defect: `coordinator/git.rs:274–415` already prepares `update HEAD NEW OLD`
   under a Git ref transaction before checkout effects. The design now explicitly
   requires reuse of this exact CAS plus named-branch and index safeguards.
2. Configured Git filters/merge drivers are confirmed execution hazards for this
   new path. Before status, worktree creation or merge, refuse configured filter
   or external merge-driver programs in the parent/source/candidate, and refuse
   replacements/grafts/shallow graphs whose interpretation is not established.
   Hooks, global/system config, fsmonitor, diff/textconv and inherited GIT_* are
   already disabled by the fixed Git wrapper. Guarantees cover Cadre-initiated
   provider requests; these checks are not OS containment against owner races.
3. The acceptance crash boundary is confirmed underspecified. Persist an exact
   accepting result OID before checkpoint. Only after verifying the same result
   and completed checkpoint publish integration adoption, accepted destination,
   stage and review invalidation in one atomic run-record replacement. An old
   record cannot make the new revision eligible. A retained accepting stage is
   inspected and explicitly revalidated; it never implies accepted consent.
4. The retry consumption boundary is confirmed underspecified. The run's
   revision-fenced handoff enters Preparing before any Git creation/merge. A
   call seeing an existing handoff returns it and never executes preparation
   again, even if no worktree exists. Interrupted creation remains retained and
   needs manual inspection; the UI provides no automatic retry/reset route.
5. Raw graph interpretation is confirmed missing from this path's contract.
   Refuse replacement refs, legacy grafts and shallow repositories; disable
   replacement-object interpretation for exact parent and ancestry commands.
   Require full native object IDs, not abbreviated revisions supplied by UI.
6. Delivery receipt semantics are confirmed ambiguous. It is terminal only for
   the current exact integration with a fresh complete configured-check bundle,
   settled complete lead review, no pending/unaccepted repair and clean paused
   custody. Record the checked source and observed containing destination
   separately. It neither executes Git mutation nor grants check status to the
   containing project commit. Missing eligibility refuses terminal delivery.


## Independent implementation review and triage

A first broad inline fresh Codex session timed out without findings. A second,
smaller inline fresh session completed (`model_reasoning_effort=low`), reviewing
the complete new native file and surrounding model/coordinator/scheduler diffs.
It produced four concrete findings, all checked against source:

1. Confirmed: checkpoint mutation crossed awaited calls after acceptance without
   a late Stop/owner/plugin-generation fence. The coordinator now has an internal
   admitted checkpoint path, with admission immediately before durable checkpoint
   transition and preservation, and after preservation before publication. The
   run's atomic acceptance/publication also checks current synchronous authority.
   A deterministic real-Git barrier regression requests Stop during the
   checkpoint diff and requires retained Accepting/Checkpointing state, unchanged
   original project and no adoption.
2. Rejected as scope expansion: a Preparing handoff has no automatic recovery
   route. This is the explicitly approved conservative interruption boundary,
   documented in the design and UI before implementation: retain exact facts and
   require manual inspection rather than replay Git or silently manufacture a
   new operation. The disable-at-worktree-creation regression verifies this.
3. Rejected against existing startup reconciliation: a crash after journal close
   and before final run publication is recoverable. `build_execution/router.rs`
   checks terminal journal custody on runtime initialization and publishes the
   run Closed without replaying Git. Observation facts are persisted before
   journal close. The delivery regression now simulates this exact pending
   publication, restarts a fresh router and requires Closed plus both original
   source/containing-head receipts. A same-runtime store I/O failure still needs
   inspection/restart; this slice does not add generic automatic recovery.
4. Confirmed: an explicit Accepting retry needlessly checkpointed an already
   completed exact result again. Reuse a Ready coordinator checkpoint only when
   its last retained after-OID equals the pinned result and its outcome is
   checkpointed-after-stop, then independently reverify worktree identity,
   cleanliness, exact raw parents and destination before atomic adoption. The
   interruption regression simulates completed checkpoint/lost publication and
   asserts acceptance reuses its exact revision.

Self-review additionally added final current-HEAD/branch and synchronous authority
checks after observation waits for publication custody, explicit same-tree/wrong
raw parent refusal and dirty-candidate refusal. This remains a cooperative owner
observation, not OS containment against arbitrary concurrent external processes.


The fresh inline follow-up reviewed the full revised native file, admitted
checkpoint and existing runtime reconciliation. It reported no concrete remaining
defects in that supplied material; it did not execute tests or inspect omitted
locking/storage code. A separate fresh inline UI/host/docs review also reported
no concrete defects and explicitly limited browser claims to mocked transitions.
The implementation retains real-Git native checks as the behavioral evidence.

Before the full floors, plugin tests passed 14/14 and focused host tests passed
2/2 with global setup deliberately omitted (no daemon build needed by these
pure bridge tests). Removing pending-repair Resume gating made the new plugin
regression fail; restoring it passed 5/5. Downgrading run.acceptRepair from host
confirmation to read made the host regression fail; restoring it passed 2/2.


A final self-review found a cross-runtime UI gap: pending repair correctly hid
Resume but also hid the pre-existing clean-pause reconciliation control needed
before acceptance in a restarted daemon. Keep explicit old-runtime recovery
visible on every paused run while Resume remains blocked for pending repairs.
The plugin regression asserts both states, and native acceptance regression now
restarts the router, refuses pre-reconciliation acceptance, explicitly adopts
clean paused custody and then accepts the same exact completed checkpoint.
Preparation and acceptance also assert the synthetic native start count never
changes. No paid/live-provider behavior is exercised or claimed.


## Explicit acceptance after a settled Stop

The coordinator approved this finite clarification before implementation: Stop
arriving during acceptance still cancels its current actor and withholds further
checkpoint/adoption. Once Stop has fully settled into clean Paused custody, a
new separately host-confirmed acceptance may verify a Prepared/Accepting exact
manual merge. It preserves Control::Stop and starts no model. Only a subsequent
separate Resume rearms native work. A repeated Stop against the new decision
still marks that actor cancelled. No preparing creation/merge is replayed.

The real-Git checkpoint regression requests Stop at an awaited diff, verifies
retained Accepting/Checkpointing state and unchanged original, simulates a
completed exact checkpoint, restarts, refuses acceptance before explicit
old-runtime clean-pause reconciliation, refuses an intervening project target,
then verifies acceptance reuses the completed checkpoint and preserves Stop.
Pending repair UI keeps explicit clean-pause recovery visible while Resume is
absent. Hiding that recovery control was falsified red, then restored green.


The independent fresh inline Stop-boundary review found no confirmed defects
but requested a direct second-Stop regression when acceptance begins with the
settled-Stop permit already enabled. This finding was confirmed as a meaningful
verification gap. The real-Git checkpoint regression now pauses that second
explicit actor at its own checkpoint diff, requests a second Stop and requires
retained Checkpointing, no integration adoption and a clean paused run before
reconciliation. Stop authorization, exact target and no-replay checks still apply.
