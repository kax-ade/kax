# Native build generation purses

## Source and dependency boundary

Reference-only Gear Zero source: `39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`, especially
`src/shared/build-coins.ts`, `src/main/core/build-coins.ts`,
`src/main/core/plugin-tools.ts`, and the allowance conformance cases. Implementation is independent.

The existing Toolbox execution implementation already supports 20 finite image, model,
video and audio operations, uploads, durable uncertain dispatch and original-job refunds.
This change must reuse it. Reviewed core parents are Toolbox #1648
`e2e0e7284eefd1958eb4109d12a06dfdd1234b10` and native build evidence #1649
`ccc0bf55808d772bf327f99666f135530d706a75`; their dependency union must be recorded
separately from the feature. Plugin pins are respectively
`a1066aace8176bad73c66916bc6c87582f2d7734` and
`695592dca9d4fe7dc610a81910265f82b5ffb463`. The final explicit plugin union/feature pin is `9828688d33f4923f83fc43a33d70f26bceac03c4` (draft #74). The plugin merge is conflict-free; the
core union resolves both branches' plugin rosters, confirmation variants, schema counts
and package references. No parent feature may be omitted.

## Behavior

Each native build has its own finite Gear Zero purse, initially zero, with a maximum
of 200 coins. The owner can review and set its total allowance, add 50 up to that cap,
or revoke future spending. A top-up changes that build's authorization; it never buys
account credits. A quote identifies the environment, actual account, project and build,
spent coins, outstanding holds, proposed cap, remaining funds and account balance.
The existing host-owned mandatory gesture confirms each increase. Agent service tools
cannot issue or accept that confirmation.

A worker draws only its native build purse. Build identification comes from the native
execution record's exact participant session and private checkout, owner, machine and
runtime. Caller-supplied build IDs cannot select a worker's purse. The owner UI may name
a build only after the native router verifies the bound project and ownership. Other
sessions in the project, completed tasks and sessions from another run cannot draw it.
An identified build call never falls back to a chat allowance. Within the approved cap,
all existing supported generation operations use the same native admission ledger.
Insufficient or revoked allowance returns an explicit request to review funds, without
provider dispatch.

The purse's stable project root and run identity are distinct from an invoking worker's
actual native cwd. Input uploads and Toolbox custody remain bound to the worker's exact
current private checkout. Budget sharing must not widen file access to the original
project or another participant.

## Native custody and lifecycle

Extend the journal with an optional tagged build identity while preserving the exact
serialization/key of existing chat scopes. New build identities include owner, machine
and run; their canonical ledger session label is generated natively. Existing journal
rows and uncertain requests remain readable, with no reset or automatic authorization.
The 200-coin bound and journal capacity/error behavior remain explicit.

A native build funding adapter resolves membership from retained records and rechecks
runtime, enabled generation, phase/control, task identity/session, native worktree
custody and current native cwd. Ambiguous membership or unavailable records fail closed.
Retired build membership must remain recognizable so it cannot silently become a chat.

Paid admission takes a build lifecycle read lease and validates current membership;
stop/wrap take the existing async write admission fence. The lease covers final
reservation/dispatch checks and the single paid HTTP request. The synchronous plugin
disable hook instead shares a short synchronous dispatch mutex with the final journal
transition; disabling before that transition wins and prevents dispatch. A request
durably marked Dispatched before disable is already admitted and may charge. A stop
that wins its admission fence prevents that request; an already dispatched request
retains its charge/uncertainty and must settle through the original job. Avoid async work while the journal's synchronous
mutation lock is held; its final callback verifies a retained synchronous native fence.
Quotes do not hold a lifecycle lease while a person reads them. Confirmation reacquires
and revalidates native scope, account/credential, purse revision and spent/held values.

Reuse the existing authoritative account lookup, capabilities, pricing, wallet checks,
auth lock, request fingerprinting, reserve-before-upload and durable dispatch-before-POST
semantics. Concurrent participants cannot spend the same last coins. Replays, crashes,
credential/account changes and late refunds cannot create funds or cross purse boundaries.
Read-only known-job reconciliation remains available after stop, with no new paid admission.
A confirmed refund restores only its retained original build purse once, capped to that
job's cost. Revocation never erases outstanding holds.

The existing Gear Zero Assets allowance panel gains a native build selector, scoped
to the bound project and local owner. Its current set/+50/revoke controls operate on
the selected build and retain the mandatory host confirmation. The UI selection is
only a request: native owner/project checks resolve it independently. Model-facing
calls cannot enumerate or choose another build; their own session fixes the purse.
Read-only job reconciliation and revocation can target a retained stopped build, while
new grants and paid generation require a currently eligible native build.

## PR boundaries

This PR implements finite build ownership and native controls. A subsequent PR implements
finite defaults per accepted human message and spoken proposals with native input
provenance and the same mandatory spending gesture. Existing attribution hashes and
pluginOrigin display claims are not spend authorization. Unlimited autoCoins is a separate
human-only policy requiring its own explicit design review; this PR does not claim it.
Protected workspaces and OAuth are excluded by the user's instructions.

## Acceptance and falsification

- Two workers of one actual build share one cap; a second build and an ordinary chat do
  not. A forged run ID, task/session swap, cwd replacement, stale runtime, stopped build,
  disable or revoked credential cannot create a paid POST.
- Set, +50 and revoke render a specific native build quote with mandatory human consent;
  replay/expired/changed-account/changed-purse quotes fail. Cancellation leaves funds zero.
- Race two non-text generations against the final available coins: only one dispatches.
  An upload failure cancels only a reserved request. A lost paid response stays held and
  is never reposted after restart. A provider-confirmed refund restores its own purse once.
- Stop/disable racing a paused pre-dispatch request prevents dispatch when it wins the
  lifecycle fence. Already admitted requests are visibly retained and reconcile safely.
- Existing v1 chat journal fixtures preserve keys, funds and uncertain requests. Old
  requests cannot be reassigned to builds. All current operation routes retain upload cwd
  custody and original account checks.
- Falsify representative native membership, stop, cap and quote guards by temporarily
  removing each and observing its regression test fail. Restore and rerun.
- Self-review then independent Claude review with every finding triaged. Run required
  Rust, real-Postgres Go, TypeScript/client, production build, top-level typecheck, all
  lints and doc checks, plus GUI browser tests and actual rendered screenshots.
- Schedule shared Cargo, database and browser resources through the parent. Preserve
  the one interactive desktop/daemon pair. Draft PRs only; no merge or auto-merge.
