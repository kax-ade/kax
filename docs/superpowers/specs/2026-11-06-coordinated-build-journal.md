# Coordinated builds: durable custody first (G14)

Status: unregistered prerequisite under verification, not implemented product behavior. G14 remains incomplete until actual
lead/worker execution, restart reconciliation, integration and honest result controls are tested.
This design is original Cadre work informed by observable lifecycle requirements in the pinned
Gear Zero product documentation. It copies no implementation, model prompts or recipes.

## Ownership and admission

The Rust machine daemon owns run identity, scheduling, project custody, durable state and elapsed
working time. The optional Game Build plugin presents snapshots and explicit controls. A prepared
G15 snapshot remains inert. An explicit, host-confirmed Start must review the frozen instructions,
project, provider/model, permissions, working-time limit, wrap reserve and parallel-worker ceiling
before any paid request or writable session starts. Normal native approval policy still applies.

A project reservation is persisted before planning, worktree creation or any model request. It is
keyed by the registered project's canonical native root and native directory identity, not its
display name or UI tab. Native handle identity also blocks differently cased aliases on
case-insensitive APFS/NTFS, where canonical spelling alone does not establish unique custody.
This is custody of a registered path, not historical filesystem-object identity: deletion/recreation
at the same path keeps the old reservation and retry identity. Native handle comparison detects
concurrent aliases only; it does not prove a recreated folder is the admitted project. Before
execution registration, the runtime must independently revalidate the reviewed snapshot and
project provenance after restart/path replacement, and require explicit reconciliation on mismatch.
No stored inode/file ID alone can establish historical identity because the OS may reuse it. A second
active or paused run for that root is refused across clients and daemon processes. Paused runs
retain custody until resumed, finished or explicitly abandoned. The reservation and initial journal
must commit in one atomic state update. Pre-replacement failures leave no new reservation; a
post-replacement parent-sync failure returns an explicit durability-uncertain receipt naming the
expected revisions. That receipt never authorizes execution: callers must reconcile committed
state and durability before acting, and must not treat every I/O error as an unchanged store.
An exact expected-revision confirmation re-reads validated state and syncs the file/parent without
reapplying a change; stale confirmation refuses. Identical admission retries also re-sync before
returning their original run, so retry success cannot bypass an earlier uncertain directory sync. Retries use
an operation ID and return the same reservation, never another run. Unknown, malformed or newer
journal versions refuse mutation and admission rather than yielding an empty store.

Conversation identity is distinct from run, lead and worker session identity. Store
`conversationSessionId`, `leadSessionId` and each independently owned `worker.sessionId` separately;
no run session overwrites the ordinary conversation bookmark. Cadre's vendor subagents remain
vendor-owned, read-only mirrors. Coordinated workers are explicitly launched independent sessions
on managed worktrees, with their own native approvals and provider/profile pins. G10 owns general
project-chat routing; this feature must expose narrow run/session attribution seams for it.

## Durable prerequisite boundary

The first slice adds a Rust journal/clock/reservation library, with no command registration,
plugin entry, model request, git mutation or automatic resume. It provides evidence for safe future
orchestration, not a simulated build. No user-facing Running status is exposed before a real
runtime is connected. Its stored vocabulary separates reserved, running, waiting, paused,
wrapping-up and terminal records; delivered, stopped, failed and incomplete are separate outcomes.
A completed worker alone is never a delivered build.

Use one bounded private versioned document in an OS-user-wide native custody directory,
independent of individual daemon state roots. The authority and its ancestors remain under the OS user's control; malicious replacement of
that directory or its lock inode by the same user is outside this cooperative custody boundary.
Journal/lock leaf opens themselves refuse symlinks/reparse points and validate the opened handle.
All production daemons for that OS user resolve
the same authority directory; tests inject an owned temporary authority. A cross-process file
lock there serializes admission and changes, including differently configured daemon state roots. Write a unique sibling temporary file, sync its contents,
atomically replace the committed file and sync its parent where supported. Reservation, run
revision and bounded ordered journal events belong to the same committed document. Run and worker
IDs are host-generated opaque IDs; caller strings never become filesystem components. Every
mutation compares the expected run revision, runtime generation and runtime-owner identity. Recovery names one reconciled dead
runtime and must leave another live daemon's runs intact. A stale callback cannot
checkpoint, release ownership, change a head or settle the replacement runtime.

Journal corruption, write failures and full capacity are visible errors. Never auto-delete
unfinished records to make room, truncate bad input, reset an unknown clock to zero, or overwrite
an unreadable state file. This prerequisite caps total retained runs at 64, including terminal idempotency records; it
intentionally refuses the 65th rather than silently deleting retry identities. Explicit terminal-history
retention must be designed before product registration; active records and retained Git refs stay pinned. Bounded history reports omitted event counts while
retaining custody, clock, supported control requests, worker attribution and checkpoints. Each
event stores its canonical custody root, phase, generation, runtime owner, clock, blocker, wrap
flag and outcome; session
and close events additionally retain the receipt or exact caller-asserted settled-session set.
The library has no delivery facts. Loaded snapshots must agree with their latest event and all
retained transitions must satisfy phase, attribution, generation and clock invariants.

## Clock and recovery

Working time is a union of active elapsed intervals measured by a monotonic clock, independent of
parallel worker totals and wall-clock timestamps. Waiting for native approval, a known provider
reset, pause, application downtime and machine sleep consume no requested working time. Worker
rate limits are typed provider facts, never inferred from English output or treated as success.
The runtime must provide measured suspension intervals or a verified platform clock that excludes
sleep; a monotonic clock by itself is insufficient. The prerequisite accepts explicit active
interval samples and claims no platform suspend implementation. Independent unblocked work may continue; when nothing can run, persist a wait with its reason and
known reset. Unknown resets and external prerequisites are typed durable blockers. They survive Pause and
refuse ordinary Resume or Wrap; this prerequisite has no blocker-resolution API. A later native
reconciliation seam must supply observed facts, never a fabricated countdown.

Persist charged time at bounded checkpoints and at every transition out of active work. Resume
uses only the remaining budget, including the original wrap reserve. Checkpoints reaching the
wrap threshold persist wrap-only state and refuse new session receipts. Actual observed overrun
is recorded honestly rather than discarded or truncated; the accounting library does not stop
native spending, and independent runtime deadline enforcement remains a registration gate. Reopening a finished run is
an explicit separately confirmed action with a new budget and generation; it cannot reuse old
acceptance evidence as proof for the new request. A crash exposes the last durable checkpoint and
an uncertainty marker for uncheckpointed work. It never silently grants that interval as a fresh
full run. An uncertain active interval has zero automatically spendable remaining allowance: the first
slice refuses resume rather than deriving time from the last checkpoint alone. A later runtime
may charge a proven upper bound on the missing interval, or request an explicit revised budget
from the person; it must never erase uncertainty on ordinary Resume. Repeated crash/recovery
cycles preserve this hold. Native process/session reconciliation must also prove that the prior
generation cannot continue spending or changing worktrees before any new dispatch.

Boot repair marks interrupted reserved/running/waiting/wrapping records recovery required, retains custody and records the interruption exactly once. It leaves a clean Paused record intact. Explicit paused adoption requires the caller to have
proven the prior runtime dead and all writers settled; it transfers owner/generation without
resuming, resetting cumulative work or clearing blockers. It does not start a model,
resend an initial commission, replay a completed worker or discard pending input. Stop invalidates
dispatch first, attempts to persist the stop request, interrupts the attributed lead/workers even
if storage is full or unavailable, and waits for settlement before reporting Stopped. Persistence
failure never prevents cancellation and never releases the durable project reservation. Unknown
settlement or recording failure is reported as recovery required, not a completed Stop. Wrap up refuses new workers and starts a bounded close; it is
not Stop. A timeout reports unresolved sessions and keeps the run blocked until reconciled.

## Execution and integration follow-ups

The next slice connects the journal to Cadre's native session manager and managed worktrees.
Registration is blocked until workers have an independently enforced bounded lifetime: a
watchdog/OS process ownership mechanism must terminate the attributed process tree on daemon
lease loss and at its admitted deadline even while the daemon is dead. A daemon-kill test must
prove bounded termination without automatic recovery spending. The journal-only slice launches
no surviving process and cannot establish this property.
Reservation precedes side effects; each worker gets a persisted start intent and attribution
before spawn, then a receipt. Recovery resolves intent-without-receipt through those stable IDs.
The parallelism cap includes starting, running, waiting and stopping workers until settlement;
retries never free a slot while an old process may still run. Explicit ownership scopes prevent
ambiguous overlap; conflicts and unowned defects are recorded, not silently reassigned as done.

Use separate integration and worker refs, immutable milestone/checkpoint refs, and source-fenced
landing through the VCS provider. Refuse branch changes, concurrent git operations, nested-repo
ambiguity, dirty user work or missing provenance without destructive repair. Stop preserves work
and refs and never resets the game folder. Failed landing keeps a recoverable candidate and
reports the exact reason. G10 retains broader thread landing/conflict-repair ownership.

Health evidence names the exact commit, verifier, checks, observed result and time. A successful
agent turn or git merge is not health. New commits invalidate affected evidence. Final close
stops writers, freezes the integration commit and verifies it, preserving the best independently
healthy candidate when a later attempt is worse or broken. Without comparable measured quality,
report only the latest verified healthy commit; do not claim it is the best. Missing or skipped
checks remain unknown. No fabricated score, game boot or passing judge record is allowed.

G17 currently supports existing immutable static exports and does not provide build/Vite or
hidden playtests. Initial execution must use explicit supported check commands with observed
exit status against a fresh materialization of the immutable candidate commit, with recorded
checkout cleanliness and relevant toolchain/dependency/generated-input identity. Results from a
different checkout, modified tree or stale build output cannot establish that candidate's health; game health stays unknown until a real verified
engine/preview path exists. G16 owns scored evidence/boards and G32 owns application keep-awake
and lifecycle affordances. These integrations must not be implied by a journal-only PR.

## Conversation input seam

A later G10 adapter may submit ordered input with durable message IDs. Receipt and completion
are different events; acknowledge only after durable receipt. The latest unanswered message,
edits, attachments and explicit routing survive restart. A commission is accepted once its durable input and reservation are committed, and is launched
only after an attributed native-session start receipt is committed. The accepted-but-not-launched
commission remains pending through a crash; explicit continuation uses that same run after
reconciliation and never starts another reservation. Questions remain conversation input, not automatic worker instructions. Explicit steer,
wrap-up and resume requests name the run and generation. The first prerequisite reserves fields
and invariants, and does not implement a competing project conversation coordinator.

## Verification before registration

Tests must falsify duplicate cross-process reservation, revision/generation checks, failure
atomicity, corrupt/newer state refusal, bounded capacity, distinct session attribution, pause/wait
clock exclusion, same-budget clean resume, uncertain-resume refusal across repeated crashes,
once-only recovery, differently configured daemon contention, preserved custody and
terminal outcome distinctions. Temporary directories and injected monotonic clocks keep them
independent of real vendor accounts, game folders and wall time. Native tests must exercise real
lock contention and read/write/reopen behavior, not only serialize structs.

Execution registration requires additional tests for stop during planning/spawn, duplicated
start replies, lost spawn receipts, old-generation completion, parallelism under cancellation,
provider-limit waits, approvals, cancellation despite storage failure, platform suspend behavior,
daemon-kill lifetime enforcement, accepted-before-launch recovery, process reconciliation,
worktree conflicts, wrong/dirty/stale verifier-input refusal, pinned commit health
and failed landing preservation. Product controls need actual packaged-plugin browser workflows
and inspected captures. Self-review and an independent review precede every committed slice;
G14 stays unchecked for a prerequisite-only PR.
