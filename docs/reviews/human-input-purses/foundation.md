# Native input provenance foundation

Status: reviewed draft foundation; no production spending route or active message allowance.

This foundation adds an optional in-process adapter observer and an opaque one-use input
capability. The capability binds exact UTF-8 words, a native receipt UUID, manager identity,
native session registration and a one-hour expiry. It is neither serializable nor part of
SessionInput. The native host caller must persist and authorize its bounded pending receipt
before minting a capability; this API alone does not authorize a coin grant.

Immediate SDK sends and combined queue sends notify acceptance only after adapter success.
Queue enqueue alone is not an attempt. Pending steers retain a native delivery UUID until
provider consumption or successful withdrawal. Adapter errors report uncertainty; only NoTurn
and successful unsteer prove non-consumption. Reviewed steers are never automatically resent
after an uncertain result. Native process exit, stop, rebind, provider suspension, registration
replacement/removal and non-report terminal input invalidate the observer's retained binding.
Public input and internal automation have no receipt. Mixed queue batches retain their
unreviewed members so a downstream controller cannot mistake them for wholly reviewed input.
Original human words are checked before plugin-prompt expansion.

The observer's methods run synchronously under the manager lock. An implementation must use
only a short admission fence and bounded nonblocking enqueue; never filesystem IO, await,
SessionManager lookup or a ledger lock. Unresolved/overlapping delivery handling and durable
accepted-receipt CAS belong to the financial controller described in design.md. No production
observer is wired in this foundation, and no public host route mints a capability yet.

Remaining before the feature works: bounded durable receipt store; unresolved/ambiguous
native acceptance fencing; optional tagged message ledger scopes; immutable invocation epoch
and final paid-dispatch fence; owner-only zero-budget Send and nonzero mandatory spending
reviews; per-message mode with no standing-chat fallback; spoken exact-substring proposal;
composer/plugin UI, fake-provider tests and browser evidence. Unlimited autoCoins remains
separately gated. Protected workspaces and OAuth remain excluded.

Independent review and triage are recorded in foundation-review.md. Native compilation, all
13 focused adapter cases, three compiled guard falsifications, the final full native workspace
and workspace/Tauri lint passed. Fresh static checks and the production client build passed.
The exact current native CLI is built and audited, and the full client suite passed.
Focused real-daemon browser tests, full Chromium and quiet timing passed. Detailed evidence
is in validation.md; no end-to-end allowance behavior is claimed.
