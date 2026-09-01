# Machine sharing: one boolean above the permission system

**Date:** 2026-09-02
**Status:** approved

## The problem

Every machine in a workspace is reachable by that workspace's members the moment it enrols.
`00007_machine_role_policy.sql` narrowed *what* a member may do — `member: read` rather than
`member: write` — but not *whether* the machine appears at all. So a person who enrols a laptop
into a shared workspace has published its name, its liveness and a read-only view of its sessions
to every colleague, and the only way to take that back is to set four grid rows to `none` and hope
nobody was granted a per-user permission.

The grid is the wrong instrument for this. It answers "who may do what here", which presupposes
the machine is on offer. What is missing is the question before it: **is this machine on offer at
all.**

## The shape

One boolean on the machine row, `shared`, owned by the machine's owner and by nobody else.

It is **not** a fifth permission. It sits *above* the role lattice as a precondition: while it is
false, the lattice is never consulted for anybody but the owner, and every layer of it —
ownership, the role grid, an explicit per-user grant — is irrelevant to everyone else. That is why
it is a boolean and not a value in `MachinePermission`: a vocabulary that could spell "not shared"
would invite a reader to union it with the others, and it does not union. It gates.

Three decisions, taken with the user:

1. **Master switch.** `shared = false` means only `ownerUserId` sees the machine. Workspace
   members, workspace admins, and people holding an explicit `Share` row all lose it. The
   alternative — gate only the workspace leg and let a named grant survive — was rejected: a
   switch with an exception is a switch somebody will misread, and the owner already has a precise
   instrument for per-person access.
2. **Full enforcement.** The flag filters the machine list, the per-caller access readout, the
   session list, the key handout, the derived daemon roster, and registry room addressing. A flag
   that only hid rows in a client would be a privacy setting that leaks under any other client.
3. **No backfill.** The column defaults to `false` and the migration sets nothing. Every existing
   machine goes dark for everyone but its owner until that owner turns it on. This is the same
   choice `00007` made for the role grid, for the same reason: a one-time revocation that is the
   point of the change rather than a side effect of it.

## Where the rule lives

**`rolelattice.Resolve`, once.** The machine layer already reads the machine row to learn its
owner and workspace; it now also learns whether it is shared, and returns `None` immediately after
the ownership check when it is not:

```
if ownerUserID == userID { return Owner }      // unchanged, still first
if !shared             { return None  }        // new
… share, grid, workspace as before
```

The ordering is load-bearing in both directions. Ownership stays first so an owner can never lock
themselves out of their own host — the same argument the existing comment makes about a corrupt
`denied` row. The sharing gate goes second so it precedes *everything* the lattice would otherwise
union, which is what makes it a precondition rather than a term.

Putting it here is what buys full enforcement for one edit. `EffectiveRole` is what
`GET /machines/access`, `GET /machines/{id}/sessions`, `GET /machines/{id}/keys`, `session.join`
and room admission all ask, and `registry_rooms_test.go` already asserts that the room
decomposition equals `CanRead(EffectiveRole(...))` **by calling it** — so that test starts
covering sharing without being told about it.

`Reader.Machine` gains a `shared bool` return, which is a breaking interface change with exactly
two implementations (`internal/relay/role.go`, `internal/org/lattice.go`). That is the intent: a
compile error at both adapters is how the second service is prevented from resolving against a
column it forgot to read.

### The seven places the lattice does not reach

Six gates and one deliberate exemption. Items 4–6 were found by an audit *after* the lattice change
was written and an independent Codex pass had reported no defects on the diff — the two routes that
resolve a **workspace** scope, and the one function that walks the grid by hand, are exactly the
places a gate in the lattice cannot see, and none of them was in the diff that was reviewed.

1. **`ListMachinesForUser`** (both services, plus the fixture store) — the query *is* the
   authorization, per its own doc, so the disjunction gains the term:
   `owner = $1 OR (shared AND (share OR workspace membership))`. Without this the row still comes
   back and only the permission beside it says `none`, which is a machine drawn in the roster with
   a red dot rather than a machine that is not there.
2. **`computeMachineShares`** — returns an empty set for an unshared machine. This is the daemon's
   roster, so it is what makes the daemon itself refuse a stranger rather than trusting the relay
   to have refused them first.
3. **`machineRooms`** — an unshared machine addresses only `user:<ownerUserId>`, dropping
   `share:<machineId>` and `ws:<workspaceId>`. Registry liveness and session events stop reaching
   anyone else. Note the socket's *joined* rooms are deliberately left alone: gating the
   addressing side is total and needs no sweep to converge. This is the only addressing function —
   all three broadcast sites in `registry.go` call it.
4. **`putKeyGrant`** — authorizes against the machine's **workspace** rather than the machine, so
   the lattice change does not reach it. While unshared, both the caller and the grantee must be
   the owner.
5. **`POST /archives/{sessionId}/fork`** — the same shape and the more serious of the two: it
   resolves `CanWrite` on the *target machine's workspace* and then emits `session.fork` on that
   machine's uplink, which is a request to run something there. Without a gate a workspace member
   could make a host whose owner had just switched sharing off resume a conversation on it. Refused
   with the same 403 the role failure uses, so which of the two stopped the caller is not
   measurable.
6. **`entitledRecipients`** (the @-mention filter) — walks the grid and the explicit share **by
   hand** rather than asking `EffectiveRole`, deliberately, per its own doc. So an @-mention on an
   unshared machine would have been persisted for a workspace member and announced into their
   `user:<id>` room carrying this machine's id and the session's. Gated after the owner arm, so an
   owner working alone still gets their own badges. **The duplication is the defect underneath
   that line** — the honest fix is for it to call the lattice, which is a change to what the
   mention filter reads rather than to what sharing means, and is not made here.
7. **`ownerOnly`** — deliberately *not* gated. `/owner`, `/fence`, `GET /shares` and the whole
   permissions editor are owner-only already, and the owner is exactly who must still be able to
   read and flip the switch.

## The wire

### Reading it

**`MachineAccess` gains `shared: boolean | null`.** `GET /machines/access` is already the
per-caller readout every machine row fetches, and "is this mine, and is it on" is a per-caller
fact. `null` means "not yours" — a non-owner is told nothing about the switch, and a machine
principal's synthetic row carries `null` too.

`MachineInfo` was the other candidate and is the wrong one, for the reason its own doc gives: it
is the payload of the `registry.machine.online`/`offline` broadcasts, so a per-caller field there
is either wrong for every recipient but the first or a fan-out of one frame per viewer.

**`MachinePermissionsResponse` gains `shared: boolean`.** Not nullable: that route is owner-only,
so the answer always exists. This is what the settings page renders its switch from, out of the
read it already makes.

### Writing it

**`PUT /machines/{id}/sharing`**, body `{"shared": true|false}`, behind the `user` gate and
`ownerOnly` — the same admission as the two permission writes, and for the same reason stated
there: this is what decides whether somebody can run commands on a host.

It follows `writeRoleGrid`'s sequence exactly — derive the share set, write, then
`announceDerivedSet` — so turning sharing off emits `share.revoked` to the daemon for everyone and
turning it on re-emits `share`. Nothing new is invented for the announcement: the diff is the same
one `sharesweep.go` performs on its tick, which is what keeps the live signal and the
reconciliation from converging on different answers.

## The interface

### The shortcut icon

`MachinePermissionIcon` draws what *you* may do on a machine, and on your own machine that glyph
is always `write` — it is the one row where it carries no information. So on an owned machine the
sharing toggle **replaces** it, at all three call sites (`MachineSection`, `DraftControls`,
`workspace/MachinesSection`).

- `LockOpen` when shared, `Lock` when not — a pair, so the two states are told apart by shape and
  not only by presence.
- A real `<button>` with `aria-pressed`, an `aria-label` and a `title`, because it is icon-only by
  instruction and a sighted reader who does not recognise the glyph otherwise has nothing to ask.
  The label says the state *and* what clicking does; `MachinePermissionIcon`'s note on
  `role="img"` explains why a bare `span` would not do, and a control needs more than that anyway.
- Rendered only when `shared !== null`. A non-owner keeps the permission glyph, and every
  local-context surface keeps rendering nothing, exactly as today: there is no relay to ask, so
  there is no switch to draw.
- The write re-reads rather than painting optimistically — `controller.refreshMachineAccess()`,
  the seam `MachineAccessNotice` already uses — so a refused change cannot linger on screen as
  though it had applied. This is `PermissionsSection`'s rule ("every write re-reads") applied to a
  one-click control.

### Machine settings

A **Sharing** block at the top of the Permissions section, above the role grid, with the same
switch and a sentence saying what off means. It goes there rather than in a new rail section
because the grid below it is inert while the switch is off, and that relationship is only legible
if they are on one page. The section is already owner-only and already reads
`/machines/{id}/permissions`, so the switch costs no new fetch and no new gate.

## Testing

- **Go, `rolelattice`** — an unshared machine resolves to `None` for a workspace member, for an
  explicit `collaborator`, and for an explicit `denied`; and to `Owner` for its owner. The last is
  the one that would silently lock an owner out.
- **Go, `internal/relay`** — `ListMachinesForUser` omits an unshared machine for a member and a
  sharee and keeps it for the owner; `computeMachineShares` is empty; `machineRooms` is the owner's
  room alone; `putKeyGrant` refuses a member and the owner-to-third-party case; the five concealing
  routes still answer byte-identically. `registry_rooms_test.go` and `role_agreement_test.go` are
  expected to cover the rest without being edited — if they need editing, the decomposition drifted.
- **Go, route** — `PUT /machines/{id}/sharing` accepts the owner, conceals a workspace admin, a
  sharee, a stranger, a machine principal and an unknown id; refuses a body without `shared`;
  announces `share.revoked` on the way off and `share` on the way on.
- **Go, migration** — the column exists, defaults false, and no row was backfilled.
- **Protocol** — the two schema additions round-trip; `pnpm --filter @cadre/protocol generate` and
  `cargo run -p cadre-protocol --bin generate` are re-run and the results committed (never
  hand-edited).
- **Client** — the toggle replaces the permission icon on an owned machine and does not on
  somebody else's; the lock and unlock labels differ; a click writes and then refreshes; the
  settings switch reflects the read and writes on change. Plus a screenshot of the row and of the
  settings block, per the GUI rule.

## What this does not do

- **No client-side revocation on the wire.** A viewer holding a stale roster keeps drawing an
  unshared machine until its next `GET /machines`. That is the same staleness `MachinePermissionIcon`
  already documents for the access badge, it is bounded by reconnect and org events, and it is
  cosmetic: every read behind the row is refused from the moment the switch flips.
- **No sharing state for local contexts.** A machine with no relay in front of it has nobody to be
  shared with.
- **No per-workspace sharing.** A machine belongs to at most one workspace, so one boolean is the
  whole question. If a machine ever belongs to two, this becomes a set and the migration is a table.

- **Archives stay workspace-scoped, and un-sharing is not retroactive.** Every archive route except
  the fork authorizes on `RoleScope{WorkspaceID: …}`, so a colleague who could list and download an
  archived session's ciphertext before the switch was thrown still can. Two reasons this is the
  right boundary rather than a gap:

  - It is **not fixable** for content anyway. Reading an archive needs a `KeyGrant` sealed to the
    reader, and the relay cannot open a box already sealed to re-seal it — the same limit
    `machineOwnerResponse` records for device revocation. A member who held a grant keeps it.
  - It is a **different question**. The switch answers "may you reach my host"; an archive is
    finished, shared work product that happened to run there. Retroactively hiding a colleague's
    own past conversations because the host owner closed the door today is a product decision
    nobody asked for, and it is the sort of thing that should be asked for explicitly.

  What *is* gated is the fork, because that is not a read of the past — it starts a process.

- **`entitledRecipients` remains a second derivation of machine access.** It now carries the
  sharing gate as well as the grid and the share, which is three rules held in two places. That is
  the shape of #164 and it should end with that function calling `EffectiveRole`; a test
  (`TestTheMentionFilterObeysTheSharingSwitch`) fails if the second copy is dropped, which makes it
  survivable rather than correct.
