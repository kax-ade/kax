# Machine permissions — a role grid and a people list, unioned

> Status: Designed · Date: 2026-08-24 · Supersedes the owner-side half of
> `2026-06-12-phase3r-gui-design.md` (the `SharePanel` in the machine picker) and changes the
> authorization rule set out in `2026-06-11-phase3r-machine-sharing-design.md` §4 and
> `internal/rolelattice/lattice.go`'s corner 1.

## 1. Goal

A machine owner opens **machine settings → Permissions** and sees two sections: a grid assigning a
permission to each *workspace role*, and a list assigning one to each *person*. The effective
permission is the union of the two. The machine's owner is always `write` and appears in neither
section. Nobody but the machine's owner can read or write either section.

This replaces a surface that was reachable only from Workspace settings → Machines → a per-row
"share" toggle, and that could only ever *add* an explicit share.

### Why the rule changed

Today a machine's permissions come from two places that the owner does not control together:

- Workspace membership grants machine access implicitly. `computeMachineShares` rule 1
  (`internal/relay/shares.go:25`) makes *every* member of the machine's workspace a share, and
  `toDaemonShareRole` (`shares.go:159-164`) maps `viewer → observer` and **everything else →
  `collaborator`**. So a plain workspace `member` gets write access — send input, approve permission
  prompts, run commands — on every machine in the workspace.
- The explicit share path is machine-owner-only precisely *because* running commands on a host is
  serious, and its own doc comment concedes the workspace path routes around that guard: *"a
  workspace admin who wants that can grant themselves a workspace-derived role instead"*
  (`internal/relay/machines.go:694-698`).

The grid makes the first path explicit and owner-controlled instead of hardcoded. The people list
keeps the second.

## 2. The rule, and two vocabularies

The permission an owner **sets** and the permission a daemon **enforces** are different
vocabularies. Keeping them apart is what confines this change to the relay.

| | values | where it appears |
|---|---|---|
| **Policy** (new) | `none \| read \| write` | the two sections, the new routes, the new table, `Share.role` |
| **Derived** (unchanged) | `collaborator \| observer`, or absent | `MachineShareInfo`, `GET /machines/{id}/shares`, the `share` uplink frame, the daemon, `crates/` |

Mapping is total in both directions:

- policy → derived: `write → collaborator`, `read → observer`, `none → omitted from the set`.
- stored share → policy: `collaborator → write`, `denied → none`, **anything else → `read`**.

That last arm is `read` and not `none`, which the first draft of this design got backwards and
review caught. `rolelattice.ShareToRole` has always read an unrecognised stored role as `viewer`, so
that renaming a role string cannot silently revoke access; defaulting the policy side to `none`
instead made the two resolvers disagree about one row — the lattice let the user into the room and
the derivation dropped them from the daemon's roster. The two must agree arm for arm, which is what
`role_agreement_test.go` exists to watch. `denied` is the only value meaning "no access", and it is
a sentinel one route writes rather than anything a rename can produce.

Evaluated for each user `u` who is not the machine's owner, with `none < read < write`:

```
grant = policy value of the Share row for (machine, u), or absent
if grant == none:            effective = none          # a deny floors, and wins outright
else:
  role  = grid[workspaceRole(u, machine.workspaceId)]   # none if the machine has no workspace,
                                                        # or u is not a member of it
  effective = max(role, grant or none)
```

The machine's owner is `write` unconditionally and is excluded from both sections and from the
derived set — the existing rule 3 (`shares.go:31-34`), unchanged, and the reason
`POST /machines/{id}/shares` refuses a self-share today.

### Defaults

`{ owner: write, admin: write, member: read, viewer: read }`, for every machine, old and new.
Only `member` differs from today's behaviour, and that is the deliberate part: a workspace member
gets read, and write must be granted rather than inherited.

**No backfill.** An absent row *means* the default, so the migration creates an empty table and
existing machines shift to `member: read` the moment the new derivation ships. This is a one-time
revocation of inherited write for plain workspace members — accepted, and called out in §10.

### Two consequences worth stating

- **A per-user `read` is usually inert.** `max` wins, so setting `read` on someone whose role
  already grants `write` changes nothing. The useful per-user values are `write`, `no access` and
  `inherit`; `read` earns its place for machines in no workspace and for grids set to `none`.
- **A machine in no workspace ignores the grid.** `Machine.workspaceId` is nullable and the
  derivation already treats that as "explicit rows are the whole answer" (`shares.go:25-26`). The
  grid renders inert with an explanation rather than being hidden, so the pane does not look broken.

## 3. What deliberately does not change

**The daemon and everything in `crates/`.** The relay derives the complete answer server-side and
pushes only the result; `computeMachineShares` serves both `GET /machines/{id}/shares` and the
daemon's roster from one function. The union happens inside that function and its output type is
byte-identical to today. Unchanged: `MachineShareInfo`, `MachineShareRevoked`, `ShareRole`, the
`share` / `share.revoked` frames, `internal/relay/sharesweep.go`'s diff, `internal/relay/orgbus.go`,
`crates/cadre-forwarder`, `crates/cadre-daemon`. A denied user is simply **absent** from the derived
set, and the revocation reaches the daemon through the path that already exists.

`ShareRole` must **not** gain a third value. A protocol test already asserts `owner` is unparseable
(`packages/protocol/src/relay.test.ts:211`); an equivalent test will assert the same for the three
policy values, so a future edit cannot quietly widen the daemon's vocabulary.

## 4. Storage

**The grid** — one new table, holding only owner-changed values:

```sql
CREATE TABLE public."MachineRolePolicy" (
    "machineId"     text NOT NULL,
    "workspaceRole" text NOT NULL,
    permission      text NOT NULL,
    "createdAt"     timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt"     timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT "MachineRolePolicy_pkey" PRIMARY KEY ("machineId", "workspaceRole"),
    CONSTRAINT "MachineRolePolicy_workspaceRole_check"
        CHECK ("workspaceRole" IN ('owner','admin','member','viewer')),
    CONSTRAINT "MachineRolePolicy_permission_check"
        CHECK (permission IN ('none','read','write'))
);
ALTER TABLE ONLY public."MachineRolePolicy"
    ADD CONSTRAINT "MachineRolePolicy_machineId_fkey" FOREIGN KEY ("machineId")
    REFERENCES public."Machine"(id) ON UPDATE CASCADE ON DELETE CASCADE;
```

Two departures from the `Share` table's shape, both deliberate:

- **CHECK constraints.** `Share.role` is free `text` with no CHECK, and `shares.go:120-123` and
  `lattice.go:196-207` both exist to survive that. A new table has no legacy rows, so the corruption
  class is closed at the schema rather than defended against in three read paths. The reads stay
  total anyway — an unrecognised value reads as `none`, the restrictive direction.
- **A real foreign key.** `public."Share"` has *no* foreign keys at all (`00003_public_baseline.sql`
  gives it a PK at :450 and two indexes at :598-602, and nothing else), so its rows already outlive
  the machines they name. That is not a precedent worth copying. `ON DELETE CASCADE` is the odd one
  out among Machine's referents — the other three are `RESTRICT` — because a policy row is
  meaningless without its machine, whereas a session or a checkout is history.

The PK's leading column is `machineId`, so no separate index is needed.

**Per-user grants** reuse `public."Share"` unchanged, with one new legal value in the free-text
`role` column: `denied`. No data migration; the two existing values keep their meaning.

## 5. The two derivation sites — the risky part of this change

The union must be implemented twice, because two independent resolvers answer two different
questions, and `internal/relay/role_agreement_test.go` exists to watch them agree.

### 5.1 `computeMachineShares` (`internal/relay/shares.go`)

Rules 1-4 are unchanged. Rule 5 changes from *overwrite* to *union*, and gains the deny case:

- Seed from the workspace members as today, but map each member's role through the **machine's grid**
  rather than through `toDaemonShareRole`. A member whose grid value is `none` is not seeded at all.
- Apply explicit `Share` rows as a union: `max(seeded, grant)`, not a replacement.
- A `denied` row **removes** the user from the set, and must do so by an explicit branch. Letting it
  travel verbatim would put a value in `MachineShareInfo.role` that `ShareRole` cannot parse — the
  Rust client `filter_map`s such an element away (`crates/cadre-forwarder/src/rest.rs:230-267`), so
  the outcome would happen to be right for the wrong reason and would silently differ from what the
  socket path does.
- `toDaemonShareRole` keeps its `everything else → collaborator` default and stops being reachable
  from this function. It stays for `internal/server/org_writes.go`'s membership fan-out, which is
  rewritten to consult the grid for the same reason (§5.3).

Rule 5's existing doc warning — that seeding from shares and layering the workspace over the top
"silently promotes every downgrade in the fleet back to `collaborator`" — becomes moot for grants
and *acute* for denies: a deny applied before the workspace seed would be overwritten by it. The
order stays "workspace first, explicit second".

### 5.2 `rolelattice.Resolve` (`internal/rolelattice/lattice.go`)

**Corner 1 dies.** Today an explicit share returns before the owner check, "which is what makes a
share a ceiling as well as a floor" (`lattice.go:143-146`). A union has no ceiling. The machine layer
becomes:

```
if a Share row exists and is `denied`   -> None            (a deny still short-circuits)
if the user owns the machine            -> Owner
otherwise                               -> max(ShareToRole(share), gridRole(workspaceRole))
```

which means `Reader` gains one method, `MachineRolePolicy(ctx, machineID) (map[string]string, error)`.
That widening is against the grain of its doc — *"a resolver that could reach a whole store would
eventually grow a rule that read something else"* (`lattice.go:103-107`) — and is accepted because
the alternative is the grid not applying to room admission at all, which would be a hole rather than
a simplification. The interface stays enumerable: six reads, not "a store".

Corner 1's tests in `internal/org/lattice_test.go` and `internal/relay/role_test.go` are **rewritten,
not deleted**: the new assertion is that a share raises and a deny floors, where the old one asserted
that a share overrides. Corners 2, 3 and 4 are unaffected.

### 5.3 The membership fan-out (`internal/server/org_writes.go:1022-1041`)

Adding or re-roling a workspace member fans out one `MachineShare` per machine in the workspace via
`ToDaemonShareRole`. That must consult each machine's grid instead, or a member added after the owner
set `member: none` would be announced as a `collaborator`. The removal path (`:940-971`) already
re-derives through `EffectiveRole` and needs only the §5.2 change beneath it.

## 6. API

All three routes are owner-only through the existing `ownerOnly` predicate (`machines.go:573-607`),
behind the `user(...)` gate — a machine token gets the same concealed 401 as a stranger, and
`TestTheMachineRefusalsAreByteIdentical` keeps the four refusals indistinguishable.

### `GET /machines/{id}/permissions`

Returns the inputs *and* the result, so the pane never joins policy against derivation itself:

```json
{ "machineId": "m-1",
  "workspaceId": "w-1",
  "roles":  { "owner": "write", "admin": "write", "member": "read", "viewer": "read" },
  "users": [
    { "userId": "u-2", "displayName": "Bob",   "workspaceRole": "member", "grant": null,    "effective": "read"  },
    { "userId": "u-3", "displayName": "Carol", "workspaceRole": "member", "grant": "write", "effective": "write" },
    { "userId": "u-4", "displayName": "Dan",   "workspaceRole": "admin",  "grant": "none",  "effective": "none"  } ] }
```

`effective` is authorization and is computed by the one authority that implements the ladder;
`grant: null` means *inherit*. `users` is every member of the machine's workspace, plus anyone
holding a `Share` row who is not a member (`workspaceRole: null`), minus the owner. For a machine in
no workspace, `workspaceId` is `null` and `users` is the `Share` holders alone.

### `PUT /machines/{id}/permissions/roles`

Body is the grid itself, flat: `{ "owner": …, "admin": …, "member": …, "viewer": … }`. A whole-grid
replace, matching the whole-list replace `MachineModelsWriteCmd` already uses; all four keys
required, because a partial route would need a merge rule for a four-row table that fits in one
request. Values equal to the default are stored anyway, so the pane shows what the owner chose
rather than what it inferred.

**Flat rather than wrapped in `{ roles }`** — settled during implementation. The relay decodes these
bodies through `internal/jsonx` by exact member name rather than through struct tags, because
`encoding/json` matches names case-insensitively and would read
`{"role":"observer","ROLE":"collaborator"}` differently from the TypeScript that wrote it (issue
#105), and on these routes that difference is a privilege level. `jsonx` reads strings, not nested
objects, so an envelope would have bought nothing and cost a decoder.

### `PUT /machines/{id}/permissions/users/{userId}`

Body `{ "permission": "write" | "read" | "none" | "inherit" }`. `write`/`read`/`none` upsert the
`Share` row as `collaborator`/`observer`/`denied`; `inherit` deletes it. Unlike today's `DELETE`,
deleting a row that does not exist is **not** an error — `inherit` is idempotent, and the concealment
argument that made "no such share" a 401 (`machines.go:770-776`) does not apply once the caller has
already been confirmed as the owner by the same handler.

### Deletions

`POST /machines/{id}/shares` and `DELETE /machines/{id}/shares/{userId}` are **removed**, along with
`ShareCreateRequest` from the protocol. They write the same row the new user route writes, and two
spellings for one row is how the two sections drift apart. `ShareCreateRequest.role` is typed
`ShareRole`, which cannot gain `none` without leaking into the daemon's vocabulary, so extending them
would be a new route wearing an old name. Their only callers are `SharePanel` and `ShareDialog`,
which this replaces; the CLI never got the surface (`crates/cadre-cli/src/usage.rs:36` records
`share` as *"Phase 3R surface that never reached this CLI"*).

`GET /machines/{id}/shares` **stays** — it is the daemon's reconciliation path and keeps its
`bearer` gate.

### Announcing a policy write

`createShare` announces the new row verbatim because "an explicit share is the most specific layer
there is" (`machines.go:756-758`). That reasoning does not survive a union: one grid write can change
many users at once, in both directions.

So both write routes derive the share set **before** and **after** the write and announce the diff —
grants for added or changed entries, `share.revoked` for entries that disappeared. This is the same
comparison `sharesweep.go` performs on its tick, so the diff is extracted into one helper used by
both rather than written twice. A failure to announce is logged and left to the sweep, exactly as
`deleteShare` does today (`machines.go:800-807`).

## 7. Machine identity durability

A permission grid is keyed on `machineId`, so it is worth being explicit about how durable that is.
Server-side it is effectively permanent:

- **No route deletes a machine.** There is no `DELETE /machines/{id}`; the only DELETE under that
  prefix is `…/shares/{userId}`.
- **The schema resists deletion anyway.** Every foreign key referencing `Machine(id)` is
  `ON DELETE RESTRICT` — `MachineFence` (:668), `ProjectCheckout` (:683), `Session` (:708).
- **Identity is anchored on the keypair.** `Machine.publicKey` is unique, and a second enrolment of
  the same key is refused with `409 KEY_ALREADY_ENROLLED` (`org/machines.go:212-233`). A machine that
  keeps its key keeps its id.

Client-side it is one file, and losing it is unrecoverable. The identity lives in
`~/.cadre/bindings/<bindingId>.json` (`crates/cadred/src/paths.rs:396-417`), which carries
`machineId`, `publicKey` and `secretKey` together; the state root is `CADRE_CONFIG_DIR ?? ~/.cadre`
(`paths.rs:29-34`). Three facts follow:

- **Re-enrolment always mints a fresh keypair.** `run_enroll_machine` calls
  `generate_signing_key_pair()` unconditionally (`crates/cadre-cli/src/verbs/pair.rs:244`), and no
  code path re-presents an existing key to `/enroll/machine`. So the 409 above is essentially
  unreachable, and there is no "this box again" request — as `machine_verb.rs:30-34` says outright:
  *"`POST /enroll/machine` creates a **new** machine row every time; nothing about the request says
  'this box again'."*
- **The "keep the id" check is purely local.** `binding_serves` / `find_binding`
  (`paths.rs:604-632`) match on `(relay, workspace, account)` and return the existing `machineId`
  without a relay call. That check needs the binding file, so it does not survive its loss.
- **The stranded row cannot be cleaned up.** `pair.rs` reports a duplicate as
  `orphaned_machine_id` and tells the user to "Remove {machine_id} on the relay" — which nothing
  can do, since there is no machine-delete route.

In normal operation the id is stable: the desktop sidecar resolves the same `~/.cadre` as the CLI,
with no version or install-id component (`packages/client/src-tauri/src/paths.rs:26-41`, kept
"byte-for-byte equivalent" to the daemon's), so restarts, reinstalls and upgrades keep it. What
actually moves it is an inconsistent `CADRE_CONFIG_DIR` or `HOME` between launch contexts, a
`bindings/*.json` that fails to parse (skipped silently, `paths.rs:530-534`), a pre-multi-binding
`relay.json` (refused, not migrated, `paths.rs:537-544`), or wiping `~/.cadre`.

**This design neither improves nor worsens that.** A grid keyed on `machineId` is stranded by a
binding loss exactly as `Share` rows, checkouts and sessions already are, and it is stranded on a
row nothing can delete. Recorded in §11 rather than solved here — the fix is a re-enrolment path
that proves possession of the old key, which is its own piece of work.

## 8. UI

A third section in `MachineSettingsModal.tsx` — the `MachineSection` union at :16, a `SECTIONS` entry
at :22, one render line at :115, plus `machine.permissions.*` keys in the `en` and `zh-CN` catalogs.
It is ordered after Folders and Models and mounted **only while current**, for the reason
`ModelsSection` is: mounting fires a read.

`components/machine/PermissionsSection.tsx` renders the two sections. Rows follow
`workspace/MembersSection.tsx`: a labelled `<ul>`, one `<select>` per row with an `aria-label`, and
an inline `text-destructive` error line. Values are translated in the UI while the wire keeps its own
spelling, the split `SessionPanel.tsx:37` already documents — the wire never sees `read`/`write` from
this pane except in the new routes' own vocabulary.

Both the owner row (in the people list) and the machine owner's identity render as **text, not a
disabled control**, which is the treatment `MembersSection.tsx:143-146` argues for: a control that
can never change is more misleading than the word itself.

**Gating.** The design originally gave `useMachineOwnership` its first production caller. **Dropped
during implementation**, and the reason is worth recording rather than quietly leaving the hook
unused: `GET /machines/{id}/permissions` is owner-only, so a non-owner's read already fails with the
relay's uniform 401 and `NotOwnerError` *is* the verdict. Probing `/machines/{id}/owner` first would
be a second round trip to learn something the first one reports, and would need a rule for what to
do when the two disagreed. The hook stays unused, which is a smaller problem than two sources of
truth about who owns a machine.

The pane therefore has four states: no relay at all (a machine reached over the local socket has one
user, and it says so), the 401, a failed read, and the sections.

**Surfaces retired.** `SharePanel.tsx` and `ShareDialog.tsx` are deleted, and `relay/shares.ts`
loses `listShares`, `createShare` and `ShareInfo`; `listUsers` stays, because `MembersSection` uses
it. `GET /machines/{id}/shares` is deliberately left unwrapped — it serves a *daemon* its roster,
and the pane wants the resolved answer instead.

Their two entry points are **rewired rather than removed**, which the design did not say and should
have: deleting the only affordance in Workspace settings → Machines would have left that surface
listing machines it could no longer manage. The per-machine button there and the "Share <machine>…"
item in `ProjectActions` / `ProjectSwitcher` now both open `MachineSettingsModal` with
`initialSection="permissions"`, so there is one place a machine's permissions are set and two ways
to reach it. `MachineSettingsModal` gains an optional `fetchImpl`, forwarded to this one section, so
`MachinesSection` keeps the test seam it already had.

## 9. Error handling

- 401 on any of the three routes → the not-owner message; no form. Covers a stale identity too,
  which is why the message names the owner rather than claiming the machine does not exist.
- A failed read renders the error **before** the pending state and offers a retry — the ordering bug
  `SharePanel.tsx:52-59` documents, kept fixed by construction rather than by memory.
- A failed write leaves the control showing the server's last known value: the pane re-reads after
  every write and renders from that response, so a rejected change cannot linger on screen as if it
  had applied.
- A machine in no workspace renders the grid disabled with an explanation, not hidden.

## 10. Testing

Every item below must fail without the corresponding change.

**Go — derivation.** The union (`max`), a deny removing a user, a deny beating a `write` grant, a
grid `none` suppressing a member, an explicit `write` raising a `viewer`, a machine with no workspace
ignoring the grid, an unrecognised stored value reading as `none`, and the default grid applying when
the table is empty. Plus: no `MachineShareInfo` ever carries a role outside `ShareRole`.

**Go — lattice.** Corner 1's replacement in both `internal/org/lattice_test.go` and
`internal/relay/role_test.go`; `role_agreement_test.go` still green.

**Go — routes.** The three routes' happy paths; the concealed 401 for a non-owner, an unknown
machine and a machine principal, byte-identical; `inherit` on an absent row succeeding; a body with
a missing grid key refused; the announce diff emitting both grants and revocations for one grid write.

**Protocol.** `MachinePermission` parses its three values; `ShareRole` still rejects all three and
still rejects `owner`.

**Client.** Component tests behind a fake `fetchImpl`: grid write, per-user write, deny, inherit,
not-owner, no-workspace, and the error-before-pending ordering. A new small e2e spec file (CI shards
by file). Three screenshot scenarios — owner, not-owner, no-workspace — reviewed as PNGs before the
work is called done.

**Migration.** The goose migration applies cleanly and the schema comparison against
`testdata/prisma-reference.sql` is updated deliberately rather than silenced.

**The one-time revocation is asserted, not assumed.** A test fixes today's behaviour (a workspace
`member` derives `collaborator`) and is rewritten to the new expectation, so the behaviour change is
visible in the diff instead of being a side effect nobody reviewed.

## 11. Deferred

- **A workspace admin can move a machine to another workspace** (`SetMachineWorkspace`) and so into a
  grid they control. Not closed here; the grid is per-machine and travels with it, but the roles it
  names then resolve against different people.
- **A scope naming both a machine and a workspace resolves the membership in the *named* workspace,
  not the machine's.** This is documented corner 3 and it predates this change — but the grid now
  applies to it, so a role held in workspace B would be mapped through machine A's grid. Unreachable
  today: every `RoleScope{MachineID: …}` in the tree sets that field alone, and `computeMachineShares`
  only ever consults the machine's own workspace, so the two derivations cannot be made to disagree
  by any caller that exists. Raised by an independent review, which could see neither fact. Worth
  closing when something first needs to ask a machine-and-workspace question, by requiring the two to
  match.
- **Re-enrolment cannot reclaim an existing machine row** (§7), so key loss orphans the grid along
  with everything else keyed on `machineId`.
- **Per-project machine permissions.** The lattice has a project layer; the grid does not reach it.
- **An audit trail** for grid and grant changes — Phase 6's audit log, not this.
