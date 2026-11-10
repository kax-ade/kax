# B design review triage

Claude tools-disabled inline review failed HTTP503; fresh Codex inline fallback used.
Source design v1 was research only, never committed/published/implemented.

Confirmed High: attempt-start sequence does not establish actual acceptance order. An older
pending steer can be consumed after a newer accepted input, and ignoring its stale completion
would leave the newer message purse drawable. Manager effort serialization covers ordinary
send calls but not later Pending-steer consumption. V2 tracks every unresolved native delivery,
blocks financial activation across overlap, invalidates on every acceptance including stale,
and requires fresh host review after ambiguity resolves. No exception for public/model input.
The pending/durable CAS also checks the invalidation fence and unresolved set. Tests must
include delayed steer consumption overlapping newer accepted send and late durable completion.

V2 fresh independent Codex review returned None and explicitly checked the ordering repair.
V3 adds concrete manager observer composition, the source delivery inventory, binding epoch
invalidation, consistent input-fence-before-ledger lock order, bounded event saturation and
exact storage/API limits; a further fresh Codex inline review returned None. These remain
text-only research artifacts and do not establish implementation/runtime correctness.
