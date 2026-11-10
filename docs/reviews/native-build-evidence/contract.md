# Native build evidence contract

This draft adds application-owned evidence readers to the native hidden-playtest producer. It
stacks on core `b6f57c090e6fd7c8f4c46635a74a4661aa1fc4d1` (documentation-only successor of
`194b78fa57b132df81bd451b59d69047e539b72a`, the reviewed test-only successor of runtime checkpoint
`f0698da759ad89e59565db2afe2d3284d9b30554`) and plugin
`352389f63a1d8903a40af993b9e89d34223e472d`. The producer creates receipts, immutable playable
sources and PNGs. This consumer does not accept caller-authored receipt provenance.

## Capture and worker identity

An exact build identifies the requested registered root, private checkout input tree and commit,
actual output directory, immutable source digest, receipt/frame/artifact IDs and PNG digest.
Observed HEAD alone does not establish derivation. Worker screens additionally require the same
native task, provider session, root and currently running receipt/provider. Exact private checkout
outputs may live outside the requested root; the producer's exact-build custody proves that case.

Worker completion, integration, command checks, native captures and model appraisals are separate
facts. The board shows native observed frames and times. It cannot infer progress from a task label
or turn a failed/unknown read into a current screen.

## One explicit image judgment

The owner quotes an explicit Claude model and rubric against two exact native frames. The ledger
freezes complete prompt and hash, provider configuration version, requested model, image facts,
raw reply and hash, actual served model when reported, and four bounded criteria. A missing score
keeps the total unknown. Parsing failure, partial output, interruption and unconfirmed process exit
remain visible uncertainty; no implicit replay occurs.

The fixed host rereads and verifies the native quote and exact PNG bytes before its own one-turn
confirmation. Generic confirmations-off and standing consent cannot bypass this gesture. Sticky
subscriptions bind asynchronous reads, consent and handoff to the live local viewer, local machine,
registered project identity/root and session workspace, including temporary authority loss followed
by restoration. The native daemon independently rechecks owner, machine, pinned root, runtime,
revision, provider route, prompt and both images before durable single-use admission. Admission
shares a lock with disable cancellation.

The isolated adapter uses actual SDK image blocks, no tools or MCP, no owner-local identity and no
normal SessionManager session. There are two slots, a turn deadline, explicit shutdown and actual
exit confirmation. Unconfirmed exit retains the slot and scratch directory until daemon shutdown.
Validation uses fake adapters and the actual pinned SDK with a fake CLI; it does not buy inference.

## Exact play

An opaque descriptor names a retained exact native receipt and source revision. The host opens the
normal Game Preview contribution and consumes the descriptor once. It requests `run.receipt`,
checks returned receipt/source identity, and uses ordinary native frame attachment and cleanup.
Selection is current only while that exact native run is attached. Revocation, detach, failed reads
and superseding UI operations clear current claims. No bearer URL is placed in the iframe.

## Limits

Native capture, vision readers and player handoff are macOS-only. Existing Linux execution remains
available. Model scores are opinions about supplied images, not proof of gameplay completeness,
physical-phone correctness, performance or phone power use. Imported reports remain unverified.
Browser screenshots and e2e evidence in this directory deliberately use scenario doubles.
Protected workspaces and production OAuth are outside this draft.
