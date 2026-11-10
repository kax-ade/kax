# Native per-message funding (G28)

This follows the reviewed human-input provenance foundation (#1656). It wires the actual SDK composer, reserved owner-host quote/confirm routes, native observer/controller, durable receipts, allowance ledger and paid dispatch. OAuth is excluded and protected workspaces remain deferred. Tests use fake billing and scripted adapters; no production paid request is needed.

## User contract

A saved default is a proposed finite total, initially zero and at most 200 coins. Every nonzero reviewed Send requires the host's complete exact-text financial dialog. Zero reviewed Send explicitly seals the same provenance without granting funds. Ordinary Send remains available. Attachments, mentions, terminal input and fork drafts retain the existing path.

Spoken tools only propose an exact current accepted substring (at most 200 characters, case sensitive; receipt age under one hour). The owner reviews the quote, account/environment, native chat/project/machine, total and spending facts separately. A later total replaces the same message purse without resetting spend or holds. Build workers always retain their native build purse. Unlimited payment is a separate Settings-only follow-up.

A submitted, queued or pending steer is not acceptance. Only native provider consumption plus durable receipt/allowance completion activates an epoch. Native delivery begins invalidate the previous epoch before an adapter call. Ordinary input, mixed batches, overlaps, uncertain sends, disable, process invalidation and restart cannot restore the prior purse or fall back to standing chat funds. The owner can explicitly switch to standing mode through a fresh standing allowance review.

## Native custody and lock order

The daemon installs one `Controller` as `Deps.input_observer` before constructing `SessionManager`, then shares its `Arc<Journal>` with Gear Zero generation. Manager callbacks never await or touch disk: they update one bounded in-memory fence and try a bounded channel send. An ordered worker persists acceptance, then serializes finite-default admission with revocation and explicit owner review under the shared fence. It rereads durable revocation and installs a receipt only if binding/fence/unresolved-delivery state still match. Spoken review requires that writer to have completed, preventing a late default write from overwriting an owner-reviewed replacement.

Generation captures an immutable standing-token or message selection at native invocation ingress, before asynchronous account/price work. The final admission never reselects a newer receipt. Reservation and durable paid-dispatch callbacks hold the message fence before the allowance journal; no manager lookup is allowed under that fence. Full native workspace checks precede fence acquisition; callback checks repeat plugin lifetime, credential and invocation lifetime checks without acquiring the manager. Native invalidation updates the fence under the manager lock, establishing manager→fence and fence→ledger as the allowed order. Fence guards end before network awaits.

A durable dispatch may still charge after subsequent input or revocation, just as an existing build/chat dispatch can. It is never replayed. Pre-dispatch invalidation releases only a still-Reserved record. Known jobs and authoritative confirmed refunds remain attached to the original purse using their retained `messageId`.

## Storage and authorization

`gear-zero-input/` is private local daemon state, with a held runtime lock, bounded versioned receipt file, marker against missing-history reset, temp-file/fsync/rename/directory-fsync persistence and full state validation before and after transactions. It stores exact human text, text digest, native receipt UUID, runtime UUID/process epoch, plugin generation, owner, machine, canonical scope, credential digest, proposed total, time, acceptance state and durable revocation bit. There are no raw tokens in receipts. Bounds: 512 receipts, 64 persisted message sessions, 32 KiB per text and 8 MiB per receipt store. Records are retained without eviction. The shared spending journal separately bounds 64 purses/512 requests/8 MiB.

Reserved host methods require a local macOS machine owner and the exact Gear Zero contribution; frame and agent tools cannot invoke them through their method vocabulary. Defaults remain bound to the original plugin generation, so disable/re-enable cannot revive a pending default; a fresh owner review can authorize retained accepted words. Reviews are one-use, connection/context/account/credential/native-binding bound, expire after five minutes and clear on disconnect/disable. Exact sends persist a pending receipt before requesting an opaque one-use native seal, then call `reviewed_input` once. The owner can revoke a retained receipt without a current Gear Zero credential or live native epoch. Only the native observer can report acceptance.

The host review renderer uses a distinct complete bounded disclosure, not the generic 2,000-character preview. It disables approval if the complete disclosure is unavailable. Every financial message review is a gesture; plugin standing consent and general confirmation settings cannot answer it.

## Recovery

Restart retains message mode and receipts while leaving every epoch paused. Capacity/storage failure stops reviewed submission and never evicts history. Drafts remain keyed to their original native destination in memory across pane changes and unmounts for the current app lifetime. Cancelling financial review retains exact text and exposes a separate ordinary-send action. An uncertain native confirmation retains text for inspection with no automatic retry or immediate fallback. The user checks the chat/receipt before choosing new work. This is local owner custody, not an OS sandbox.
