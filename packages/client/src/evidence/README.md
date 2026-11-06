# Spot evidence core

This host-internal module is the independent first part of G19. It is not wired
to preview plugins, native IPC, the composer or any agent transport yet. The
[design](../../../../docs/superpowers/specs/2026-11-06-spot-comments-evidence.md)
defines the remaining capture, confirmation, rendering and unsent delivery flows.

The host supplies an authorized stable viewer/machine/workspace scope, frame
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
in-memory draft is cleared. UI confirmations before stop, discard or delete
remain integration work. The controller has no send/spawn/composer method.

`EvidenceHistory` retains actual labelled native thumbnails, bounded by age,
count, encoded bytes, surface count and pin count. Pins outlive ring eviction;
authorization teardown must clear both the history and any annotation state.
The host opts into recording, calls `sampleDue`, and skips a busy native slot.
`EvidenceNativeCalls` serializes observation/capture/input with one user waiter
and no sample queue. Stop/reload/close must invalidate the coordinator and tear
down the native surface outside its queue. Abort rejects local observers; it
cannot itself preempt a native call or prove that the game stopped.

Colocated tests use real IndexedDB semantics through `fake-indexeddb` and a
controlled unit decoder. They cover quota/abort rollback, CAS writers, scope and
generation changes, immutable images, bounded frame history and native-call
arbitration. They do not certify WebKit persistence, real image decoding, native
pixels or plugin/composer integration; those need the full G19 integration tests.
