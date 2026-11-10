# Spot evidence core

This host-internal module powers G19 spot comments in Game Preview, file-image
panes and the model viewer. It seals and saves evidence, reviews exact payloads,
and prepares durable unsent composer drafts. It has no agent dispatch API. The
[design](../../../../docs/superpowers/specs/2026-11-06-spot-comments-evidence.md)
describes capture, confirmation, rendering and unsent delivery flows.

The host supplies an authorized local profile/viewer/machine/workspace scope, frame
generation and capture binding. Schema validation does not establish authority.
`SealedEvidence.seal` copies inputs, admits bounded image headers, requires the
host decoder to verify dimensions, then hashes immutable pixels. A decoder that
only repeats the header is suitable for unit fixtures, not production capture.
Model-render resource associations remain explicitly unverified. No method
accepts a desktop capture target, URL or script.

`EvidenceRepository` stores documents, immutable blobs, reference counts and
logical quota accounting in one IndexedDB transaction. It resolves writes only
after commit. Revisions protect concurrent saves and deletes. Blob deduplication
stays within a stable scope, and restoration verifies the digest and dimensions.
The 64 MiB logical budget counts encoded pixels, serialized records/keys and
fixed bookkeeping reservations; it cannot guarantee browser disk availability.
An abort rolls all writes back. This store is not encrypted and does not claim
protection against another program controlling the host origin or local profile.

`EvidenceController` preserves unsaved edits, advances CAS after older saves
commit and rechecks authorization after asynchronous operations. Recovery needs
host review; identity changes cannot be approved into another scope. The host
must notify or query the controller on lifecycle/authorization changes so its
in-memory draft is cleared. Host dialogs review stop, recovery, deletion and exact staging/delivery payloads. The controller has no send/spawn/composer method.

`EvidenceHistory` retains actual labelled native thumbnails, bounded by frame
count (150), encoded bytes (48 MiB globally), surface count and pin count. There
is no age eviction. Pins outlive ring eviction;
authorization teardown must clear both the history and any annotation state.
The host opts into sampling, calls `sampleDue`, and skips a busy native slot.
Adaptive deadlines aim at 66 ms and back off after costly or failed work. Native
capture can read the existing G18 cooperative simulation descriptor under a
250 ms deadline. Its clock is explicitly game-reported; unavailable clocks use
host elapsed time. Clock/start/seed changes split reels, and late clocked samples
are rejected. No event tape or replay is implemented. `filmPicks` chooses up to
eight chronological frames at least 90 ms apart; `renderFilmSheet` decodes one
input at a time and seals their IDs, hashes, time basis and offsets into a
separate comment attachment. Temporary input pins are released on every path.
`EvidenceNativeCalls` serializes observation/capture/input with one user waiter
and no sample queue. Stop/reload/close must invalidate the coordinator and tear
down the native surface outside its queue. Abort rejects local observers; it
cannot itself preempt a native call or prove that the game stopped.

Colocated tests use real IndexedDB semantics through `fake-indexeddb` and a
controlled unit decoder. They cover quota/abort rollback, CAS writers, scope and
generation changes, immutable images, bounded frame history and native-call
arbitration. Playwright additionally exercises real browser codecs, IDB, model rendering,
file-image recovery, history, comparisons and ordinary composer Send. Its native
and daemon seams are explicit doubles, so it does not certify actual native
pixels or WebKit persistence. Local custody is not relay verified. Ordinary
composer clears are ambiguous with upload starts in assistant-ui's public API;
the outgoing candidate remains fenced until exact onNew or reviewed discard.
