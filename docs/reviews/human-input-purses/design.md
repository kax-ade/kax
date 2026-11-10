# G28 B: finite allowances for reviewed human input

Status: reviewed follow-on design; native provenance groundwork is described in
foundation.md. The financial behavior and production host routes remain pending. Protected workspaces, OAuth,
unlimited autoCoins, paid inference and production writes are excluded. Original Gear Zero
source is reference only (39ae325a11776b6606d2e3cee5d38a9e4f79f5a2).

## Product behavior

A saved per-message default is a finite proposal (initially zero; maximum 200), never a
standing spending grant. Sending through the native host with a nonzero proposal opens the
mandatory spending review: exact typed words, session/project, account/environment, proposed
total, spent/held, remaining and balance. Confirmation both seals this specific input and
submits it once. With a zero default, the ordinary native host Send action still seals the
exact human-composed input but grants zero, allowing a later spoken proposal to cite that
accepted input. Public wire/plugin/CLI input remains unsealed. Cancel submits nothing and
grants nothing; the ordinary send path remains available with no new generation allowance. The UI must clearly distinguish queued from
accepted. Message input is never automatically resent after an uncertain result.

A model may propose a spoken allowance, default 50 and bounded by 200, only by citing an
exact bounded substring of a retained native reviewed/accepted human receipt. Natural
language and model proposals do not authorize spending: the owner must review and perform
the host spending gesture. The quote identifies the original exact words and current epoch.
The spoken total supersedes the same epoch's finite default; it is not an additive second
purse. Existing spending and holds remain. A newer accepted input makes the old epoch
ineligible for new spending; original jobs/refunds retain their original purse.

Native build membership takes precedence. Build workers cannot create or fall back to a
per-message budget. Existing explicit chat/build budgets remain separate. The native owner
selects per-message mode; in that mode an absent/invalid/exhausted epoch fails closed and
never falls back to the old standing chat allowance. Switching back to standing-chat mode
requires fresh host review of that purse, so a mode change cannot silently reactivate old
funds. Every invocation selects exactly one purse at ingress.

## Trust boundary

SessionInput.pluginOrigin, public clientMsgId, transcript role, attribution hashes and
ReplyContext.local are not human proof. Public session.input cannot mint a reviewed seal.
Only the native reserved host send/confirmation routes may call a manager-only reviewed-input API.
Zero-budget Send creates provenance only; all nonzero defaults and later spoken grants still
require the separate mandatory financial review and gesture.
The seal binds native UUID, runtime, exact typed text/hash before prompt expansion, session,
project/machine/owner and proposal. A nonzero proposal additionally binds current
account/credential and the one-use quote revision. Before activating it, recheck account and
credential; a change while input is queued leaves that accepted input with zero allowance.
Pending sealed inputs have a bounded lifetime: expiration does not resend/drop an ordinary
queued message, but it makes the delivered receipt ineligible for financial activation.
No new public optional wire field can manufacture that capability.

A manager-private TrustedInput value travels alongside the command and onto native
QueuedMessage state; never deserialize it from a public command or transcript. All callers
of the ordinary handle path carry no seal. The host route cannot attach pluginOrigin or
accept arbitrary injected prompt/fullText. Unreviewed automation, delegate/plugin turns,
CLI public input, replay and restored queue entries receive no spending seal. Direct calls
by the local process owner retain the repository's existing trust model; this does not claim
hardware or hostile-owner authentication.

## Native acceptance and race handling

Introduce a native input delivery observer whose events cannot be injected via public
DaemonEvent. It observes exact native delivery IDs and original reviewed seal, not user
attribution. It must cover all three actual acceptance points:

- immediate SDK delivery only after AgentSession.send returns Ok;
- queue flush only after its combined AgentSession.send returns Ok, retaining each drained
  native message's seal and exact original text;
- steer only from State.deliver_steer, both immediate Delivered and provider-consumed echo.
  Pending/NoTurn are not acceptance.

A mixed queue batch containing unreviewed input cannot activate a reviewed epoch. Several
reviewed messages combined into one send activate only the latest retained message in native
delivery order; earlier per-message purses are not additive. A held human mention, rejected
adapter send, removed queue entry, failed persistence or unresolved send never activates a
purse. A restored/replayed queue entry loses its seal and cannot activate funds after restart.
For the initial implementation the native reviewed-input route rejects terminal, image and
mention submissions explicitly; these keep ordinary input behavior with no per-message grant.
Queue and steer for ordinary SDK text remain supported.

Track every native actual-delivery attempt as a bounded unresolved delivery ID, including
Pending steers until consumed or proven withdrawn. At every attempt start, pause the active
epoch and increment its invalidation fence. At every acceptance, including an older/stale
completion, clear the active epoch and increment the fence again. Never merely ignore a stale
acceptance: it can have reached the model after a newer delivery. Any overlap marks all
involved attempts financially ambiguous. No per-message purse becomes drawable while another
delivery remains unresolved or from an ambiguous attempt. Clear ambiguity only through a
fresh explicit host review after all pending deliveries are resolved; do not infer ordering
from clientMsgId, attempt-start sequence or adapter response timing. A lost pending-steer
consumption/withdrawal response leaves funding paused visibly rather than guessing.

Normal immediate/flush sends already share the manager's effort delivery mutex; the observer
still covers automation, direct public paths and pending steers, whose later consumed echo can
outlive that mutex. A rejected/uncertain attempt grants nothing and does not restore the old
epoch. Mere queue enqueue does not pause the running accepted epoch because the text has not
reached the adapter. Queue flush/steer delivery begins the tracked attempt; native withdrawal
must prove a pending steer cannot later be consumed before resolving it. Unknown public input
must not allocate unbounded receipt state. Late durable acceptance completion checks both its
accepted native fence and the empty unresolved set before installing an epoch. Any subsequent
acceptance/attempt invalidates that pending installation, even if it belongs to an older ID.

A generation invocation captures immutable active native epoch before its first async work.
Reservation and final dispatch recheck the epoch under the same admission fence used by input
invalidation. Input invalidation which wins before the durable Dispatched transition prevents
new paid POSTs; already dispatched requests retain charge/uncertainty. Upload may release the
lease and must revalidate on reacquisition. A new input never retargets an old request or its
refund. Calls during the adapter submit gap fail closed and may be deliberately retried by the
caller after acceptance; there is no automatic paid repost.

## Durability and limits

Before submitting reviewed input, persist a bounded pending receipt and its exact words. The
manager invokes a synchronous native acceptance hook under the state lock; it updates the
in-memory delivery epoch only after the pending receipt exists, and durable accepted status
must succeed before making the purse drawable. No await or filesystem IO occurs under the
manager lock: use an ordered native pending-acceptance queue and pause generation until its
durable completion; completion checks the retained native delivery sequence again. A crash
between adapter acceptance and durable status leaves pending/uncertain, never active. Failure
reports status without resending input.

Store receipt UUID, runtime/sequence, original text/hash, account/scope, status and optional
purse identity in a versioned bounded native file with explicit byte/count limits and atomic
writes. Retain failures and known jobs for reconciliation; never evict a funded/held/uncertain
purse to make room. Capacity failure refuses the reviewed path before submission; ordinary
zero-budget send remains available. Runtime restart starts with no active epoch, retaining
receipts/jobs read-only. Reuse the existing ledger with an optional tagged message identity
so old chat/build serialization and keys remain byte-compatible. Existing finite cap,
reserve/upload/dispatch/refund/account checks remain authoritative.

## Validation and PR boundary

Implement as a separate stacked draft after build purses. Design self-review and a fresh
independent other-harness review must precede commit. Tests must distinguish queued,
provider-consumed steer, adapter rejection, combined mixed batch, concurrent delivery/late-consumption order, overlapping ambiguous deliveries,
plugin-prompt expansion, forged origin/clientMsgId, ordinary CLI input, restart and capacity.
Falsify at least the native seal check, acceptance gate, epoch invalidation and original-purse
refund guard; restore and rerun. Use fake vendor/HTTP and actual native host confirmation
browser flow at wide/narrow widths. Run full Rust/live-relay, real-PG Go, TS/client/browser,
production build, typecheck and all lints/docs under parent resource leases. Draft only.

## Open implementation issue

A sync State::deliver_steer acceptance hook and asynchronous durable receipt writer need an
explicit ordered completion protocol. A best-effort on_event listener or current async
attribution store is insufficient. Before coding, settle exact manager observer/API ownership
and ensure generation invalidation also covers other manager-internal input producers. The
manager currently has many public and internal input paths; an exhaustive delivery inventory
is required, including image/PTY, automation and resume seed sends, even where the reviewed
route deliberately does not support them.

## Source inventory and observer implementation direction

The current tree has three AgentSession.send producers: ops::input, ops::flush_queue and
Inner::fire_loop in automation_ops. Branch seed input routes back through ops::input. Steer
submission is ops::steer_queued; actual consumed acceptance is State::deliver_steer, reached
both immediately and through State's provider-event pump. Raw PTY keystrokes use
pty_ops::pty_input and must invalidate spending, while admitted cursor-report answers must
not create human receipts. The reviewed route initially supports SDK text only. All other
input producers are unreviewed invalidations, including manager-internal automation.

Session already has a private native epoch that changes per agent registration. Bind each
reviewed receipt/delivery to that epoch and invalidate on native stop/rebind/takeover/provider
switch or registration removal, in addition to runtime restart, plugin disable and credential
change. A resumed process cannot inherit an active message purse merely by reusing sessionId.
Observe these lifecycle changes natively, never by consuming user-injectable wire events.

The proposed composition boundary is a Deps-injected synchronous native input observer with
bounded try-send event delivery. Channel saturation increments the invalidation fence and
leaves funding paused; a dropped event can never allow an older queued persistence result
to activate funds. Hook methods run under manager state lock, take only a short
input-state/dispatch fence, and perform no journal/filesystem IO. Queue saturation atomically
pauses funding and records a visible unavailable state. A separate ordered worker persists
accepted receipt status and sets the already-approved finite ledger limit, then activates the
epoch only after rechecking the exact runtime/binding/delivery fence and empty unresolved set.
If this final compare fails, the retained purse remains ineligible; no input or paid call is
resent. New delivery invalidation and paid journal Dispatched share the same short dispatch
fence; already dispatched requests retain their original purse.

Avoid lock inversion: manager state may take the short input fence, so code holding that fence
must never query SessionManager state. Capture native epoch before acquiring input state;
changes are delivered through the observer and invalidate its retained fence. Durable writer
holds no manager/input lock while doing IO; it only takes input state for final activation.
Paid dispatch takes the short input fence before entering the journal mutation; its callback
checks that retained guard without locking it again. No path may hold the ledger mutation
lock and then acquire the input fence. Native hook processing never takes the ledger lock.


## Concrete storage and API bounds

Use at most 512 retained text receipts and 8 MiB of serialized receipt storage, with exact
UTF-8 typed text limited to 32 KiB per sealed submission. Keep at most 64 tracked financial
sessions and 64 unresolved native deliveries per tracked session. The pending native review
map has at most 64 one-use tokens with a five-minute expiry; the approved queued seal lasts
at most one hour. Retain funded/held/uncertain records and the active receipt. Pruning is
limited to expired zero-funded terminal receipts with no outstanding review/delivery/job;
explicit capacity errors otherwise. Existing ledger limits remain 64 purses/512 requests/
8 MiB, including message purses. Never delete a spent request just to reclaim a budget slot.
The UI must expose capacity exhaustion rather than authorizing an unjournaled purse.

The only manager entry point carrying a seal is an in-process reviewed_input method. Its
opaque capability has private fields and is minted by a manager method only after the native
host handler verifies its owner scope and exact approved input. Do not add a serializable
trusted/human flag to SessionInput. Normal handle always passes no seal. Native host routes
for zero-budget Send and financial quote/confirm are reserved outside plugin SDK/model
allowlists, bound to native owner/session/project. The process-owner trust limitation is
explicit: the receipt proves the reserved native host path and exact acceptance; it does not
claim to defeat arbitrary code already running with the OS owner's authority.

The input observer is initialized before SessionManager and shared with the generation
router at composition. A bounded ordered worker persists Accepted status and, for a nonzero
already-approved cap, calls the existing journal set_limit before attempting active-epoch
installation. Any journal, account/credential or CAS failure leaves the accepted input with
zero drawable allowance and a retained explicit status. Background activation cannot outlive
plugin disable/runtime or native registration-epoch changes. Human input is never resent to
repair allowance persistence. Scoped reads/revoke use original receipt/purse identity after
invalidation; paid invocation only uses the immutable captured currently eligible epoch.
