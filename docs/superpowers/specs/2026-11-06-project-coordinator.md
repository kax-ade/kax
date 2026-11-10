# Project coordinator and working threads

G10 in #1580. Reference inspected read-only at Gear Zero Desktop
`39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`: the game conversation routes work to
independent branches; a thread keeps progress, decisions, before/after revisions and landed work
through resolution, reopening and deletion. Its director integration preserves refs and repairs
conflicts outside the user's checkout. This implementation is original Cadre code.

The optional Project Coordinator plugin provides an explicit project coordinator and agent tools.
The Rust service owns Git, durable records and session dispatch. It uses Cadre's ordinary vendor
adapters, plugin write confirmations and attributed plugin turns. It is not a timed build scheduler
(G14), an OS sandbox (G09), or a separate OAuth client.

One thread has one isolated Git worktree and branch, one unfinished dispatched turn at a time,
and ordered progress/decision records. Start records the committed before revision before sending;
Stop and checkpoint await native session shutdown and record the after revision and uncommitted
file list. Uncommitted work is never silently committed or reset. Resolving is bookkeeping and
requires a checkpoint. Reopening preserves the branch. Delete hides the thread; the record,
worktree and preservation refs remain. Nothing cleans up work automatically.

Landing is a preview/apply transaction. Preview freezes the source head, destination head and
symbolic branch. Apply rechecks all three, canonical repository custody, clean indexes/worktrees,
and observed managed process exits. Hierarchical native writer guards exclude overlapping
managed launches throughout Git mutation and publication; a unique worker owns its thread until
observed exit. Landing prepares Git's HEAD/branch transaction, retains index.lock through staged
and unstaged validation/ref publication, and aborts/reaps a failed prepared transaction. It
fast-forwards only; it never checks out another branch. A
divergence prepares a repair thread from the destination head and merges the source there. The
user or explicitly started native repair worker resolves and commits there, then requests a new landing preview. The repair
must retain both input commits in its ancestry. No repair runs in the user's checkout.

Nested repositories and gitlinks are detected and refused with a preservation message in this
first implementation. They are not silently flattened, omitted or rewritten. Explicit nested
repository adoption/landing remains a G10 follow-up. Per-turn results are Git revision/file facts,
not claims of tested game quality or screenshot comparisons.

The service initially permits the local owner only. Every call resolves its own project anchors
through the existing filesystem authorizer. Durable private state is under the shared config
authority, independent of daemon --state-dir; a file lock serializes instances. Admission and
revision changes are durably written before external side effects. An interrupted operation is
shown as recovery required and is never automatically retried or resent. Native directory/repo
identity is revalidated before execution. One shared project custody reservation in the build journal covers up to eight coordinator
workers. Its explicit Coordinator purpose cannot activate a timed-build clock. Every mutation
reserves or confirms this custody before effects, so unfinished timed builds block coordinator
mutations. Both the thread record and journal receive the native session UUID before process
launch. Native acceptance is observed and recorded separately; uncertain input is never resent.

After a dead runtime, a local owner must personally stop all project worker processes and make
an explicit, audited assertion naming the exact retained native receipt set. This closes only
coordinator custody, never timed builds, and requires a fresh checkpoint. Closed coordinator
reservations are durably archived to avoid exhausting the active journal; exact retries still
read the original admission and cannot execute again. Working-thread tools resolve their exact
retained worktree back to the original project and reauthorize its current grant.

Validation includes real temporary Git repositories, native fake-adapter integration, concurrent
revision refusal, restart/recovery, dirty/detached/moved branch refusal, conflict repair, preserved
refs after deletion, plugin rendering and ordinary host dispatch. Every new safety behavior must
have an observed failing mutation before the change is reported as verified.
