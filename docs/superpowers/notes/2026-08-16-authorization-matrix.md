# Per-route authorization matrix — the 40 routes being ported to Go

**Date:** 2026-08-16
**Status:** acceptance criterion for the TypeScript → Go port of the relay's REST surface.
A rule absent from this document is a privilege hole nothing downstream will catch.

> ## Corrections — read before trusting a row
>
> **Every `file:line` in this document points into a tree that no longer exists** — the
> TypeScript relay was deleted in #112. Correction 9 says where each rule lives in Go. Read it
> first if you came here for an anchor rather than for a rule.
>
> This document was written against the relay as it stood on the morning of 2026-08-16. The
> port then changed the relay, partly *because* of what this document found, and executing it
> turned up places where it was wrong to begin with. **It is a hypothesis that was checked, not
> scripture.** Nine known divergences, all found by re-reading the source rather than the table:
>
> 1. **§C-5's example does not hold.** It claims a project member "downgraded to `viewer` by an
>    `observer` share cannot create a checkout". Creation's machine gate is `canRead`, `canRead`
>    is `role !== null`, and every share role maps to at least `viewer` — so a share cannot
>    produce that refusal at all. The reachable asymmetry is a machine that has **moved
>    workspace**: 400 on create, 200 on delete. The asymmetry §C-5 reports is real; the route to
>    it is not.
> 2. **§1.7 and §C-6 describe a `GET /users` that no longer exists.** It now uses
>    `listUsersVisibleTo` and `readUserPrincipal` (commit `fee6b60`). Porting the description
>    would have re-published the whole relay's directory to any principal, machine tokens
>    included — the exact defect §C-6 identified.
> 3. **§1.4's `DELETE /projects/:id/members/:userId` row is stale.** It records "no owner-target
>    refusal"; the route now answers 409 (commit `b2ea0d5`). §C-4's resolution note contradicts
>    the table row — the note is right.
> 4. **§1.2's archive-settings row still says 403** in the table body while §C-3 records the
>    unification to 401. The note is right.
> 5. **Line numbers have drifted by roughly 120 lines** throughout — `POST /enroll/machine` is at
>    `:1645`, not `:1526`. Cite by symbol, not by line.
> 6. **§1.5 omits a decoder-level rule**: `POST /workspaces/:id/invites` must treat an explicit
>    `role: null` as a 400 rather than falling back to the default. Zod rejects `null` for an
>    optional; Go's exact-name decoder must too.
> 7. **§1.6's `POST /machines/:id/key-grants` row and §A.2's first exception are both stale.** The
>    route no longer answers 404 for an unknown machine and 403 for the rest: all four
>    authorization refusals are now the uniform **401**, because the 404/403 split made one valid
>    user token an oracle over machine ids and workspace attachment among nine siblings that conceal
>    precisely to prevent that (issue #104 item 2). The three 400s, which are about the *body*, are
>    unchanged. §A.2 therefore has **one** exception left, not two: `PUT
>    /workspaces/:id/archive-settings`, and §C-3 already records that as unified to 401 as well.
> 8. **The machine surface is ten routes, not nine.** `DELETE /machines/:id/shares/:userId` landed
>    after this document was written (issue #104 item 6, §C-8): owner-only, uniform 401 on every
>    refusal including "no such share", and it re-derives the sharee's remaining role rather than
>    announcing a bare revocation — a sharee who is also a workspace member keeps a role, so
>    `share.revoked` would strip an entitlement they still hold. `GET /users` moved the other way in
>    the same period: it is now `readUserPrincipal`, so a machine token is refused outright.
>    §1.6's `/sessions` row is also softened in the source: the comment there no longer claims the
>    ladder is the same as `/keys`, and issue #104 item 4 records why the two differ deliberately.
>
> Rows 2, 3, 4, 7 and 8 are the same shape: **a fix landed and the document did not move.** That is the
> expected failure mode of an acceptance criterion written before the work, and the reason the
> port re-read every rule against current source instead of transcribing this file.
>
> ### 9. Every TypeScript source this document cites has been deleted
>
> The TypeScript relay is gone (#112). `packages/relay/` does not exist, so **no `app.ts:NNNN`,
> `archive/routes.ts:NNN`, `effective-role.ts:NN` or `store-prisma.ts:NNNN` anchor below
> resolves against anything** — they are citations of the tree this document was the acceptance
> criterion for, kept for provenance and readable only in git history. The shipped rules now
> live in Go, in two binaries. This row-less mapping is a *starting point*, not a re-anchoring:
> it names the file that holds each family, and finding the individual rule inside it is still
> a read.
>
> | This document says | It is now |
> | --- | --- |
> | `effective-role.ts` — the lattice | `EffectiveRole` in **both** `services/api/internal/relay/role.go` (cadre-relay) and `services/api/internal/org/lattice.go` (cadre-api) — two copies, one per binary, both share-first |
> | `effective-role.ts:61-86` — `computeMachineShares` | `computeMachineShares` in `services/api/internal/relay/shares.go` |
> | `app.ts` §1.6 — the machine plane | `services/api/internal/relay/machines.go` (now **ten** routes; see correction 8) |
> | `app.ts` §1.1-1.5 — workspaces, projects, members, invites, keys | `services/api/internal/server/org.go` (reads) and `services/api/internal/server/org_writes.go` (the 22 writes) |
> | `archive/routes.ts` — the archive family | `services/api/internal/relay/archive_routes.go`, except `PUT /workspaces/{id}/archive-settings`, which is `updateArchiveSettings` in `services/api/internal/server/org_writes.go` |
> | `store-prisma.ts` — the store's own predicates | split by binary: the org predicates (`RevokeAuthKey`, `CreateCheckout`, `UpsertProjectMember`, `ListUsersVisibleTo`) are in `services/api/internal/org/`; the relay's writes (`UpsertKeyGrant`, `UpsertShare`, `DeleteShare`) are in `services/api/internal/relay/registry_pgstore.go`, its reads in `pgstore.go` |
>
> Corrections 1-8 all hold against the Go source, checked symbol by symbol on 2026-08-17 while
> re-anchoring #104. Cite Go by **symbol**: a line number here would rot the same way the ones
> below did, which is why this table carries none.
>
> ### 10. `POST /projects/:id/checkouts` has a Go-only answer the relay never had (#368)
>
> **409 `folder already checked out`**, when another project already holds the folder. §1.3's row
> and §A.1's non-enumeration list both predate it: the relay had no unique index on
> `ProjectCheckout`, so two clients could file one folder under two projects and neither was
> refused. Migration `00006_one_checkout_per_daemon_project.sql` adds a partial unique index on
> `daemonProjectId` — the daemon guarantees one project per `(machine, path)`, so that column is a
> unique proxy for the folder — and `CreateCheckout` maps the violation onto this answer.
>
> **It is the one refusal on this surface whose body carries more than `error`**, and that is a
> disclosure decision rather than an oversight: it names `projectId`, `projectName` and
> `checkoutId` **only when the holding checkout's project shares a workspace with the project the
> caller asked for**, which is precisely when `GET /checkouts` already shows the caller that row.
> A holder in another workspace — reachable, because a machine can move workspace and nothing
> rewrites its old checkouts — is refused with the bare string. The disclosure is what lets the
> client offer confirm-and-move in one round trip; withholding it in the other case keeps the
> route off §C-8's list of enumeration oracles.

**Sources read in full, and the only sources the body of this document asserts from** — all of
them deleted with the relay; the corrections block above is the one part that asserts from Go:

- `packages/relay/src/app.ts` (1773 lines) — 39 of the 40 handlers.
- `packages/relay/src/archive/routes.ts` (628 lines) — `PUT /workspaces/:id/archive-settings`.
- `packages/relay/src/effective-role.ts` (86 lines) — the role lattice.
- `packages/relay/src/app-helpers.ts` (27 lines) — `readUserPrincipal`, `readBearerPrincipal`, `sendUnauthorized`.
- `packages/relay/src/store-prisma.ts` (2186 lines) — the authoritative store; several
  authorization preconditions live here and nowhere else.
- `packages/relay/src/auth.ts` (299 lines) — token verification. **Read because the brief asked
  for a search outside the handler and the lattice; it is where the eleventh rule class lives.**
- `packages/protocol/src/relay.ts` — request schemas, several of which *are* privilege bounds.
- `packages/relay/src/live-core.ts:300-362` — where the `share` / `org` events these routes emit
  become authorization changes on live sockets.

Line numbers are as of the current worktree HEAD (`1e31f8e`). All 56 `app.<verb>(...)`
registrations were enumerated to confirm the 40 targets and their lines; the 16 routes not on
the list (`/health`, `/auth/register|login|refresh|logout`, `/auth/device/poll`,
`/auth/devices` ×3, `/auth/recovery/*` ×5, `/auth/challenge`, `/auth/verify` ×2) are out of
scope and are only mentioned where they change a shared rule.

---

## 0. The lattice, stated once

`effectiveRole(store, userId, scope)` (`effective-role.ts:13-36`) resolves **most-specific-wins**
and returns `WorkspaceRole | null` (`owner | admin | member | viewer`, protocol
`relay.ts:412`). `null` means *no layer grants*.

Resolution order, exactly as written:

1. **machineId** (`:16-22`) — explicit `Share` row first (`store.findShare`,
   `store-prisma.ts:702`), mapped `collaborator→member`, `observer→viewer`
   (`effective-role.ts:38-40`). Else machine owner → `"owner"` (`:20`). Else the machine's
   `workspaceId` is *injected into the scope* and resolution falls through (`:21`).
2. **projectId** (`:23-30`) — `WorkspaceProjectMember` row wins outright (`:25`); else the
   project's `workspaceId` is injected and resolution falls through (`:27-28`).
3. **workspaceId** (`:31-34`) — `WorkspaceMember` row.
4. `sessionId` is accepted in `RoleScope` (`:9`) and **never consulted** — session-layer grants
   live on the daemon (`:14-15`). Archive routes pass it; it is inert.

Capabilities (`effective-role.ts:50-58`):

| predicate | true for |
|---|---|
| `canManage` | `owner`, `admin` |
| `canWrite` | `owner`, `admin`, `member` |
| `canRead` | any non-`null` role (i.e. `viewer` and up) |

`sendUnauthorized` is **always 401 `{"error":"unauthorized"}`** (`app-helpers.ts:4-8`).
`readUserPrincipal` = `readBearerPrincipal` then `kind === "user"` or `null`
(`app-helpers.ts:24-27`); `readBearerPrincipal` requires a literal `Bearer ` prefix and a
non-empty token before calling `auth.checkToken` (`app-helpers.ts:10-22`).

**Two precedence facts the port must reproduce exactly**, both locked by tests
(`effective-role.test.ts:53-63`, `:74-82`):

- An `observer` **share downgrades** a workspace `admin` to `viewer` on that machine's scope.
  Shares are consulted before ownership and before workspace membership.
- The machine-owner check (`:20`) runs *after* the share check, so a share row on the owner
  would downgrade the owner too. `POST /machines/:id/shares` blocks that one case in the
  handler (`app.ts:1734`) and nowhere else.

---

## 1. The matrix

Column legend, per the brief:
**(1)** route · **(2)** `app.ts` line · **(3)** principal kinds + status when the kind is wrong ·
**(4)** capability + scope · **(5)** special-case rules beyond the lattice · **(6)** row-level
filtering · **(7)** preconditions enforced in the store · **(8)** exact failure statuses and
whether existence is concealed.

Grouped into seven tables purely for width; every table has the same eight columns and every
route has exactly one row.

### 1.1 Device-authorization flow

| Route | Line | Principals / wrong-kind status | Capability · scope | Special rules | Row filtering | Store-enforced preconditions | Failure statuses · concealment |
|---|---|---|---|---|---|---|---|
| `POST /auth/device/start` | 536 | **Anonymous.** No principal is read at all; an `Authorization` header is ignored rather than rejected. No wrong-kind status exists. | none · global | Mints `deviceCode` = 32 random bytes (`:542`), `userCode` = 8 chars over a 32-symbol alphabet ≈ 40 bits (`:544`, `:163`, `:170-177`), TTL 600 s (`:545`, `DEVICE_AUTH_TTL_MS` `:161`). `devicePublicKey` is caller-asserted and unverified (protocol `relay.ts:570-573`). | n/a | `createDeviceAuthRequest` **store-prisma.ts:2119** — writes `status:"pending"` + `expiresAt`; enforces nothing. `userCode` uniqueness is a DB unique constraint only (`findDeviceAuthRequestByUserCode` uses `findUnique`, **:2138-2141**) and there is **no** collision-retry loop, unlike `createWorkspaceInvite` (**:1957-1977**). | 400 `bad request` on schema failure (`:539`). Otherwise 200. Never 401/403/404. |
| `POST /auth/device/approve` | 619 | **User only** (`readUserPrincipal`, `:620`). Machine token → **401**; anonymous → **401** (`:622`). | none · global — *any* authenticated user | The approver's own id is bound to the request (`:636`), so the device receives a token for **the approver's account**. Nothing ties the approver to whoever called `/auth/device/start`; that is the device-flow design, and it means the only defence against a phished `userCode` is its 40 bits and the global rate limiter. | n/a | `approveDeviceAuthRequest` **store-prisma.ts:2148-2159** re-checks `status === "pending"` and `expiresAt > now` **inside a transaction** (`:2151`). The handler's identical pre-check (`app.ts:632`) is advisory (TOCTOU) — the store's is authoritative. | 401 unauthenticated; 400 `bad request` (bad body, `:627`); **400 `invalid request`** for unknown / expired / non-pending `userCode` (`:633`) and for the store's `null` (`:639`). Deliberately **400, never 404** → does not disclose whether a `userCode` exists. |

### 1.2 Workspaces

| Route | Line | Principals / wrong-kind status | Capability · scope | Special rules | Row filtering | Store-enforced preconditions | Failure statuses · concealment |
|---|---|---|---|---|---|---|---|
| `POST /workspaces` | 816 | User only (`:817`). Machine / anonymous → **401** (`:819`). | none · global — any authenticated user, unlimited | Creator is seeded as `owner`: the membership row is written by the store, not the handler. | n/a | `createWorkspace` **store-prisma.ts:1676-1690** — one transaction creating `Workspace` **and** the `WorkspaceMember{role:"owner"}` row (**:1681-1687**). A port that creates the workspace without that row produces an orphan nobody can read. | 401, 400 (`:824`). |
| `GET /org` | 832 | User only. Machine / anonymous → **401** (`:835`). | none at route level — the *collection* carries the authorization | **Yes.** Workspaces = `listWorkspacesForUser` (**store-prisma.ts:1704-1714**), i.e. exactly the caller's `WorkspaceMember` rows, each stamped with that row's role. Nested projects (`app.ts:842`) and checkouts (`:843`) are then **unfiltered** — every project and every checkout of every workspace the caller belongs to, regardless of project membership or machine visibility. | as above | `listWorkspacesForUser` **:1704**; `listWorkspaceProjects` **:1827**; `listCheckoutsForProject` **:1850**. None enforce a precondition; the membership join *is* the filter. | 401 only. |
| `GET /workspaces` | 864 | User only → **401** (`:867`). | none at route level | Same filter as `/org`, without projects (`:870-871`). | `listWorkspacesForUser` rows | **store-prisma.ts:1704** | 401 only. |
| `GET /workspaces/:id` | 874 | User only → **401** (`:877`). | `canRead` · **workspaceId** (`:881-884`) | none | n/a | `findWorkspace` **:1692**; `null` → **401** (`app.ts:889`), *not* 404. | 401 for "no role" **and** for "workspace does not exist" — **conceals existence**. |
| `PATCH /workspaces/:id` | 894 | User only → **401** (`:897`). | `canManage` · **workspaceId** (`:906-909`) | Body is parsed **before** the role check (`:900`), so a malformed body yields 400 to authorized and unauthorized callers alike — no oracle. | n/a | `renameWorkspace` **:1716-1723** is an `updateMany`; `count === 0` → `null` → **401** (`app.ts:914`). | 401, 400. **Conceals existence** (401, not 404). |
| `DELETE /workspaces/:id` | 919 | User only → **401** (`:922`). | `canManage` · **workspaceId** (`:926-929`) | **Refuses while machines remain** → **409** `workspace has machines` (`:931-934`), checked in the handler via `listMachinesInWorkspace`. This guard is *not* in the store: `deleteWorkspace` would happily null out `machine.workspaceId` (**store-prisma.ts:1739-1742**), silently orphaning every machine. Emits `workspace.removed` to the member list captured **before** deletion (`:936`, `:942`). | n/a | `deleteWorkspace` **:1725-1761** — transactional cascade; returns `false` when absent → **401** (`app.ts:940`). | 401, 409. **Conceals existence.** |
| `PUT /workspaces/:id/archive-settings` | **`archive/routes.ts:234`** | User only (`:235-236`) → **401**. | `canManage` · **workspaceId** (`:245`) | Enabling the archive with no `ArchiveStorage` configured → **409** (`:247-249`). `recoveryMode:"org-key"` without an `orgRecoveryPublicKey`, computed against the *merged* next state → **400** (`:252-258`), duplicating the schema-level refusal at `:240-242`. | n/a | `updateWorkspaceArchiveSettings` **store-prisma.ts:1356-1371** — `updateMany`, `count === 0` → `null` → **404** (`routes.ts:260`). No authorization is enforced there. | **403** `forbidden` for insufficient role (`:246`) — the **only workspace route that does not use 401**. 400 (bad body / org-key). 409 (storage). 404 (`:251`, `:260`). The 404s are reachable only by a caller who already passed `canManage`, and a stranger hits the 403 first (a nonexistent workspace resolves `role === null` → 403), so existence is not disclosed via 403-vs-404 — but "authenticated and refused" **is** distinguishable from "unauthenticated", unlike everywhere else. |

### 1.3 Workspace members

| Route | Line | Principals / wrong-kind status | Capability · scope | Special rules | Row filtering | Store-enforced preconditions | Failure statuses · concealment |
|---|---|---|---|---|---|---|---|
| `GET /workspaces/:id/members` | 946 | User only → **401** (`:949`). | `canRead` · **workspaceId** (`:953-956`) | A `viewer` sees the full member list including roles. | Member rows whose `findUserById` resolves; a row whose `User` is missing is **silently dropped** (`:961-964`). Not an authorization filter, but a port that inner-joins produces the same output and one that left-joins does not. | `listWorkspaceMembers` **:1802**, `findUserById` **:854**. | 401 only. **Conceals existence.** |
| `POST /workspaces/:id/members` | 969 | User only → **401** (`:972`). | `canManage` · **workspaceId** (`:981-984`) | **Owner clamp (body):** `role === "owner"` → **400** (`:976`), *before* the role check. **Owner-target refusal:** an existing member whose role is `owner` → **409** `forbidden` (`:991-994`). Target must be a real user → **400** (`:986-989`). **No relationship is required of the target** — any relay `userId` (obtainable from `GET /users`) can be added. Side effects: one `share` `MachineShareInfo` per machine in the workspace when the target has a `publicKey` (`:1001-1011`), and `member.changed` to `[target]` (`:1012`). | n/a | `upsertWorkspaceMember` **:1763-1774** — `update: { role }`, i.e. it **overwrites** an existing role. Contrast `addWorkspaceMemberIfAbsent` **:1782-1793**. | 401, 400, 409. **Conceals existence.** |
| `PATCH /workspaces/:id/members/:userId` | 1016 | User only → **401** (`:1019`). | `canManage` · **workspaceId** (`:1028-1031`) | Same owner clamp on the body (`:1023` → 400) and same owner-target 409 (`:1037-1039`). Target must already be a member → **401** (`:1033-1036`), not 404. Same `share` + `member.changed` fan-out (`:1051-1062`). | n/a | `upsertWorkspaceMember` **:1763** (overwrites). | 401 (unauth, non-manager, **and non-member target**), 400, 409. |
| `DELETE /workspaces/:id/members/:userId` | 1066 | User only → **401** (`:1069`). | `canManage` · **workspaceId** (`:1073-1076`) | Owner-target refusal → **409** (`:1082-1084`). No self-removal special case: an admin may remove themselves. Emits `member.changed` to `[userId]` (`:1087`) — which does re-derive that user's live rooms (`live-core.ts:355-358`) — but emits **no** `share` event, so the daemon is never told the role is gone (see §C-9). | n/a | `removeWorkspaceMember` **:1809-1814** (`deleteMany`, no guards). | 401 (unauth, non-manager, non-member target), 409. |

### 1.4 Projects, checkouts, project members

| Route | Line | Principals / wrong-kind status | Capability · scope | Special rules | Row filtering | Store-enforced preconditions | Failure statuses · concealment |
|---|---|---|---|---|---|---|---|
| `GET /workspaces/:id/projects` | 1091 | User only → **401** (`:1094`). | `canRead` · **workspaceId** (`:1098-1101`) | none | **None** — every project in the workspace is returned to any member, including `viewer`s and including projects the caller is not a project-member of (`:1103`). | `listWorkspaceProjects` **:1827**. | 401 only. **Conceals existence.** |
| `POST /workspaces/:id/projects` | 1106 | User only → **401** (`:1109`). | `canWrite` · **workspaceId** (`:1118-1121`) | Emits `project.created` to every workspace member (`:1124`). | n/a | `createWorkspaceProject` **:1816-1820** — no existence check on the workspace; unreachable because `canWrite` implies a member row. | 401, 400. |
| `GET /projects/:id` | 1128 | User only → **401** (`:1131`). | `canRead` · **projectId** (`:1135-1138`) — resolves project-member row first, else the project's workspace membership (`effective-role.ts:23-30`) | none | n/a | `findWorkspaceProject` **:1822**; `null` → **401** (`app.ts:1142`). | 401 only. **Conceals existence.** |
| `DELETE /projects/:id` | 1148 | User only → **401** (`:1151`). | **`canManageProject`** (`app.ts:262-270`) · **projectId ∨ workspaceId**: `canManage(workspaceRole)` **or** `canManage(projectMemberRole)` (`:1156`) | The workspaceId passed is the **row's** `project.workspaceId`, never the path (`:1156`) — a port that trusts a caller-supplied workspace here creates a confused-deputy. Emits `project.removed` to the member list captured before deletion (`:1160`, `:1166`). | n/a | `deleteWorkspaceProject` **:1903-1919** — transactional cascade (sessions detached, checkouts + project members deleted); `false` → **401** (`app.ts:1163`). | 401 only. **Conceals existence.** |
| `POST /projects/:id/checkouts` | 1170 | User only → **401** (`:1173`). | **Two** checks: `canWrite` · **projectId** (`:1183-1186`) **and** `canRead` · **machineId** (`:1193-1195`) | **Cross-scope containment:** `machine.workspaceId === project.workspaceId` or **400** `machine not in this workspace` (`:1188-1191`) — the same 400 is returned for `machine === null`, so machine existence is not disclosed. Emits `checkout.created` to all workspace members (`:1204-1208`). | n/a | `createCheckout` **:1834-1843** — no re-validation of either constraint. | 401 (unauth, no project write, no machine read), 400 (bad body / machine mismatch). |
| `DELETE /checkouts/:id` | 1212 | User only → **401** (`:1215`). | `canWrite` · **projectId** of the checkout's project (`:1225-1227`) | **No machine-level check** — asymmetric with creation (see §C-5). | n/a | `findCheckout` **:1845**, `deleteCheckout` **:1885-1892** (transactional read-then-delete; `null` → **401**, `app.ts:1233`). | 401 for unauth, unknown checkout (`:1221`), missing project, and insufficient role. **Conceals existence.** |
| `GET /projects/:id/members` | 1244 | User only → **401** (`:1247`). | `canRead` · **projectId** (`:1251-1254`) | none | Rows whose `findUserById` resolves (`:1258-1263`), same silent drop as the workspace variant. | `listProjectMembers` **:1941**. | 401 only. **Conceals existence.** |
| `POST /projects/:id/members` | 1267 | User only → **401** (`:1270`). | **`canManageProject`** · projectId ∨ the row's workspaceId (`:1280`) | **No owner clamp and no owner-target refusal.** `OrgProjectMemberRequest.role` is the full `WorkspaceRole` including `"owner"` (protocol `relay.ts:482-485`), unlike `WorkspaceMemberRequest` which the handler clamps at `app.ts:976`. Target must be a real user → 400 (`:1284`), but **need not be a member of the workspace**. No `share` / `org` event is emitted at all. | n/a | `upsertProjectMember` **:1921-1932** — `update: { role }`, overwrites. | 401, 400. **Conceals existence.** |
| `PATCH /projects/:id/members/:userId` | 1297 | User only → **401** (`:1300`). | `canManageProject` (`:1310`) | Same missing clamps as POST. Target must already be a project member → **401** (`:1314-1317`). | n/a | `upsertProjectMember` **:1921** (overwrites). | 401, 400. |
| `DELETE /projects/:id/members/:userId` | 1332 | User only → **401** (`:1335`). | `canManageProject` (`:1340`) | Existing project member required → **401** (`:1344-1347`). No owner-target refusal — a project `owner` row **can** be deleted here, unlike a workspace `owner`. | n/a | `removeProjectMember` **:1947-1952**. | 401 only. |

### 1.5 Invites and auth keys

| Route | Line | Principals / wrong-kind status | Capability · scope | Special rules | Row filtering | Store-enforced preconditions | Failure statuses · concealment |
|---|---|---|---|---|---|---|---|
| `POST /workspaces/:id/invites` | 1353 | User only → **401** (`:1356`). | `canManage` · **workspaceId** (`:1365-1368`) | **Redeemable-role clamp at mint:** `WorkspaceInviteRequest.role = RedeemableRole.default("member")` (protocol `relay.ts:463-465`, `RedeemableRole = WorkspaceRole.exclude(["owner"])` `:460`) → `owner` fails schema parse → **400** (`:1361`). TTL is `deps.inviteTtlMs` and is **not clamped** (`:1374`) — contrast the auth-key route. | n/a | `createWorkspaceInvite` **:1954-1978** — up to `INVITE_CODE_ATTEMPTS` retries on the `P2002` code collision. | 401, 400. **Conceals existence.** |
| `POST /invites/workspace/consume` | 1379 | User only → **401** (`:1382`). Machine token cannot redeem. | **none** — the invite code *is* the authorization; scope is the invite's `workspaceId` | **Every precondition is in the store** (below). The handler only maps `null → 400`. | n/a | `consumeWorkspaceInvite` **store-prisma.ts:1980-2022**, one transaction: **redeemable-role re-check before the claim** (`:1985-1986` — an `owner` row returns `null` *without burning the invite*), **single-use** via `usedByUserId: null` in the `updateMany` guard (`:1991`), **expiry** via `expiresAt > now` (`:1992`), and membership written with **`update: {}`** so an existing role is never rewritten (`:2004-2018`). | **400** `invalid invite` for unknown, used, expired, `owner`-roled, or dangling-workspace (`:1392`, `:1397`). One status for all five → no oracle distinguishing "no such code" from "already used". |
| `POST /workspaces/:id/auth-keys` | 1403 | User only → **401** (`:1406`). | `canManage` · **workspaceId** (`:1415-1418`) | **Redeemable-role clamp at mint:** `AuthKeyCreateRequest.role = AuthKeyRole = RedeemableRole` (protocol `relay.ts:519`, `:527`) → `owner` → **400**. `maxUses` defaults to 1 and is bounded by `INT32_MAX` (`:528`). **TTL clamp in the handler** (`app.ts:1425-1428`): `min(requested ?? deps.inviteTtlMs, AUTH_KEY_MAX_TTL_SECONDS)` — the operator-config fallback is clamped too, deliberately. Raw token returned exactly once (`:1439`). | n/a | `createAuthKey` **:2040-2060** — stores only the hash. | 401, 400. **Conceals existence.** |
| `GET /workspaces/:id/auth-keys` | 1442 | User only → **401** (`:1445`). | `canManage` · **workspaceId** (`:1449-1452`) | `toAuthKeyInfo` (`app.ts:247-260`) omits `tokenHash` — a port that serializes the row wholesale leaks the verifier. | Store-side: keys of **this** workspace only. | `listAuthKeys` **:2067-2072** — `where: { workspaceId }`. | 401 only. **Conceals existence.** |
| `DELETE /workspaces/:id/auth-keys/:keyId` | 1457 | User only → **401** (`:1460`). | `canManage` · **workspaceId** (`:1464-1467`) | **Cross-scope containment lives in the handler:** the key must appear in `listAuthKeys(:id)` or **401** (`:1469-1472`). | n/a | `revokeAuthKey` **store-prisma.ts:2074-2082** — `updateMany where: { id }` with **no workspace predicate**. The containment is *only* the handler's list-scan; a Go port calling a repository `RevokeAuthKey(keyID)` without re-scoping gets cross-workspace revocation. | 401 for unauth, non-manager, and for a `keyId` belonging to another workspace. **Conceals existence.** |
| `POST /invites` | 1478 | `readBearerPrincipal` + explicit `kind !== "user"` → **401** (`:1479-1482`). | none | Tombstone: `kind:"user"` → **410** `user invites have been replaced by open signup` (`:1489-1491`); `kind:"machine"` → **410** `machine invites have been replaced by auth keys` (`:1493`). **The 401 and the 400 both precede the 410**, so an unauthenticated caller is told 401 and a caller with a bad body is told 400 — a port that short-circuits to 410 changes two observable behaviours. | n/a | none | 401, 400 (`:1485`), 410 ×2. |
| `POST /enroll/machine` | 1526 | **Anonymous is admitted.** But: if an `authorization` header is present *at all* and does not resolve to a **user** principal → **401** (`:1532-1536`). A machine token, an expired token, or a non-`Bearer` scheme therefore fails closed rather than degrading to an anonymous enrolment (rationale `:1521-1524`). | **none** — the auth key is the capability; scope is the key's `workspaceId` | **Redeemable-role clamp at redemption** (`:1564`, `isRedeemableRole` → `store.ts:198-200`): a stored `owner` key still enrols the machine but grants **no membership**, reported as `membership: null` (`:1563`, `:1579`). **Attribution:** `ownerUserId = redeemer?.id ?? authKey.createdByUserId` (`:1560`) — machine ownership follows the redeemer, which is what `effectiveRole`'s owner branch then turns into `owner` on that machine. **Membership is never rewritten** in either direction. **Ordering is load-bearing:** validate key → 409 on duplicate `publicKey` (`:1550-1553`) → *then* spend a use (`:1555`) → create machine. Any other order burns a single-use key on a re-enrolment. Emits `member.changed` for the redeemer (`:1576`). | n/a | **`incrementAuthKeyUses` store-prisma.ts:2099-2117** is the authoritative check and is a *single conditional UPDATE*: `revokedAt: null` (`:2107`), `expiresAt > now()` (`:2108`), `uses < maxUses` unless `maxUses === 0` (`:2109`). The handler's identical pre-check (`app.ts:1541-1548`) is advisory — the comment at `:2084-2098` records that a read-then-write let a `maxUses:1` key enrol two machines. Also `findAuthKeyByHash` **:2062**, `addWorkspaceMemberIfAbsent` **:1782-1793** (`update: {}`), `createMachine` **:930-946**. | **400** `invalid auth key` for unknown / revoked / expired / exhausted (`:1547`, `:1557`); **400** `bad request` (`:1529`); **401** only when a *present* `authorization` header is not a valid user token; **409** `key already enrolled` (`:1552`). |

### 1.6 Machines

| Route | Line | Principals / wrong-kind status | Capability · scope | Special rules | Row filtering | Store-enforced preconditions | Failure statuses · concealment |
|---|---|---|---|---|---|---|---|
| `GET /machines` | 1594 | **User or machine** (`readBearerPrincipal`, `:1595`). Anonymous → **401** (`:1597`). | `canRead` · **machineId**, evaluated once per machine | **Self-machine bypass (list form):** a machine principal sees exactly its own row and no roles are resolved (`:1604-1606`) — `effectiveRole` is never asked about a machineId-as-userId. | **Yes, and it is the whole authorization.** `store.listMachines` (**:1012-1017**) returns every machine on the relay; the handler keeps those where `canRead(effectiveRole(principal.id, { machineId }))` (`:1608-1611`). O(n) role resolutions, each up to 3 store reads. A port that filters in SQL must reproduce share-then-owner-then-workspace precedence exactly, including the `viewer` downgrade. | none — `listMachines` is unfiltered by design | 401 only. Body is `MachineInfo` from `toMachineInfo` (`advertisements.ts:42-59`) plus liveness from the in-memory `online` set. |
| `GET /machines/:id/sessions` | 1615 | **User or machine.** Anonymous → **401** (`:1618`). | `canRead` · **machineId** (`:1626-1627`) | **Self-machine bypass:** `principal.kind === "machine" && principal.id === id` skips the role check entirely (`:1625`). A *different* machine's token falls through and its `machineId` is passed to `effectiveRole` as a `userId` — always `null` in practice → 401. **The machine's existence is never checked**; an unknown id with no grants is 401, and the self-bypass path would return `[]`. | none — all sessions of the machine (`store.listSessions` **:1144-1150**) | `listSessions` **:1144** — no guards. | **401** uniform, by explicit design (comment `:1622-1624`: a caller must not distinguish "exists but not yours" from "does not exist"). |
| `GET /machines/:id/keys` | 1632 | **User only** — a machine principal is refused here (`:1634`) even for itself, unlike `/sessions`. Machine / anonymous → **401**. | **Not the lattice.** `canRead`-equivalent, machine scope, but computed by hand | **Sharee-or-owner:** `machine.ownerUserId === principal.id` **or** `store.findShare(machine.id, principal.id) !== null` (`:1638-1639`). `effectiveRole` is **not** used, so **workspace membership grants nothing here** — see §C-1. | **Yes:** `listKeyGrants(id, principal.id)` (**store-prisma.ts:1169-1184**) returns only grants addressed to the caller, ordered `keyId` ascending (the ordering is load-bearing for clients that keep one key per session, `:1170-1171`). | `listKeyGrants` **:1169**; `findShare` **:702**. | **401** uniform including unknown machine (`:1640`, comment `:1637`). |
| `POST /machines/:id/key-grants` | 1644 | User only (`readUserPrincipal`, `:1645`) → **401**. | `canWrite` · **workspaceId of the machine** (`:1655-1656`) — note the scope is the **workspace**, not the machine, so a machine-level `observer` share does not restrict it | **Containment:** `grant.machineId === :id` or **400** (`:1651`). **Grantee-or-manager:** `principal.id === grant.granteeUserId || role === "owner" || role === "admin"` (`:1657`) — spelled inline rather than via `canManage`, same predicate. A machine with **no** workspace is unusable here even for its owner → 403 (`:1654`). | n/a | `upsertKeyGrant` **:1152-1167** — composite-key upsert, validates nothing: `granteeUserId` is not checked to be a real user or to have any relationship to the machine. | **404** `not found` for an unknown machine (`:1653`); **403** `forbidden` for a workspace-less machine (`:1654`), insufficient role (`:1656`), and posting on another user's behalf (`:1658`); 400 ×2. **This is the only `/machines/:id/*` route that discloses machine existence** — see §A and §C-2. |
| `GET /machines/:id/owner` | 1663 | User, machine, **or anonymous** — the principal may be `null` and is optional-chained (`:1664`, `:1667-1670`). Wrong kind is not a separate status; everything that fails the predicate is **401**. Note the store is read (`findMachine`, `:1666`) **before** authentication is established. | **Not the lattice.** Machine-owner-only | **Self-machine bypass** (`principal.kind === "machine" && principal.id === id`) **or** user-is-owner (`:1669-1670`). Workspace admins and sharees are refused. **Data conditions are reported as auth failures:** owner user missing → 401 (`:1673`); owner has no `publicKey` → 401 (`:1674`). | n/a | `findMachine` **:869**, `findUserById` **:854**. | **401** for every failure, including unknown machine and an owner with no key. **Conceals existence.** |
| `GET /machines/:id/fence` | 1685 | Same as `/owner`: user, machine, or anonymous; `findMachine` runs before the predicate (`:1688`). | Machine-owner-only, identical predicate (`:1689-1692`) | **Self-machine bypass** or user-is-owner. | n/a | `getMachineFence` **store-prisma.ts:1076-1084** returns `null` **only when the machine row is absent**; a machine that has never claimed a lease yields the `UNCLAIMED_FENCE` defaults (`:157-161`, `:1083`), not `null`. | **401** uniform (`:1693`, "uniform deny"). The **404** at `:1695` is effectively unreachable — the machine was found one line earlier. A port that 404s on "no fence row" diverges: TypeScript returns `fenceEpoch: 0` and friends. |
| `POST /machines/:id/shares` | 1723 | **User only** (`:1725`) → 401 for machine and anonymous. | Machine-owner-only (`:1728`) | **Owner-only, not lattice:** `machine.ownerUserId === principal.id`, uniform 401 for everything else including unknown machine. Target must exist (`:1732`), must have a `publicKey` (`:1733`), and **must not be the owner** — "self-share would downgrade the owner" (`:1734`), all **400**. `ShareRole` excludes `owner` (protocol `relay.ts:337`), so the mint-time bound is schema-level. Emits `share` (`:1736-1739`) → `live-core.ts:310-327` forwards it to the machine's uplink **and** re-derives the grantee's live visibility rooms. | n/a | `upsertShare` **:694-700** — `update: { role }`, overwrites an existing share silently. | 401 (unauth, wrong kind, non-owner, unknown machine), 400 ×4. **Conceals existence.** |
| `GET /machines/:id/shares` | 1743 | User, machine, **or anonymous** (`:1744`, optional-chained at `:1747-1749`); `findMachine` precedes the check. | Machine-owner-only + self-machine | Predicate identical to `/owner` and `/fence`. Returns `computeMachineShares` (**effective-role.ts:61-86**), a **derived** view: every workspace member of `machine.workspaceId` except the owner and except users with no `publicKey`, mapped through `toDaemonShareRole` (`viewer→observer`, everything else `→collaborator`, `:43-48`), then **explicit `Share` rows overwrite** those entries (`:79-84`). This is what the daemon is told about who may talk to it — the port must reproduce the last-write-wins order or the daemon's default roles change. | The derivation *is* the filter (owner excluded, key-less users excluded). | `listWorkspaceMembers` **:1802**, `listShares` **:707**, `findUserById` **:854**. | **401** uniform (`:1750`). **Conceals existence.** |

### 1.7 Cross-cutting reads

| Route | Line | Principals / wrong-kind status | Capability · scope | Special rules | Row filtering | Store-enforced preconditions | Failure statuses · concealment |
|---|---|---|---|---|---|---|---|
| `GET /users` | 1699 | **User or machine** (`readBearerPrincipal`, `:1700`). Anonymous → **401** (`:1702`). A machine uplink token is accepted. | **none · global** | none | **None whatsoever.** `store.listUsers` (**:714-719**) returns every user on the relay — `userId`, `displayName` — joined with `presence.listOnline()` for liveness (`:1704-1706`). No tenancy, no workspace scoping. See §C-6: this is the leak that `GET /machines` was explicitly fixed for (`:1582-1592`). | `listUsers` **:714**. | 401 only. |
| `GET /ice-servers` | 1709 | User or machine (`:1710`). Anonymous → **401** (`:1711`). | **none · global** | The TURN credential is HMAC-bound to `principal.id` and a TTL (`:1717`, `turn.ts`), so the identity is used for *credential derivation* rather than for admission. With no `turnSecret`/`turnUrl` configured the response is STUN-only or empty (`:1715-1719`) — never an error. | n/a | none | 401 only. |

---

## A. Concealment inventory

The rule the codebase follows almost everywhere: **401 for every authorization failure, including
"the object does not exist"**, so a caller cannot enumerate. Getting this backwards in the port
is a disclosure bug in one direction and a broken client in the other.

### A.1 Routes that answer 401 where 403 or 404 would be the naive choice

Every one of these returns `sendUnauthorized` (`app-helpers.ts:6-8`) to an **authenticated**
caller whose token is perfectly valid:

| Route | Line(s) of the concealing 401 | What is concealed |
|---|---|---|
| `GET /workspaces/:id` | 884, 889 | role absent **and** workspace nonexistent |
| `PATCH /workspaces/:id` | 908, 914 | non-manager **and** nonexistent (via `renameWorkspace → null`) |
| `DELETE /workspaces/:id` | 928, 940 | non-manager **and** nonexistent (via `deleteWorkspace → false`) |
| `GET /workspaces/:id/members` | 955 | membership / existence |
| `POST /workspaces/:id/members` | 983 | non-manager / nonexistent workspace |
| `PATCH /workspaces/:id/members/:userId` | 1030, **1035** | non-manager; **and a target who is not a member** — 401, not 404 |
| `DELETE /workspaces/:id/members/:userId` | 1075, **1080** | as above |
| `GET /workspaces/:id/projects` | 1100 | membership / existence |
| `POST /workspaces/:id/projects` | 1120 | non-writer / nonexistent |
| `GET /projects/:id` | 1137, 1142 | no role **and** project nonexistent |
| `DELETE /projects/:id` | 1157, 1163 | not a project manager **and** nonexistent |
| `POST /projects/:id/checkouts` | 1185, 1195 | project nonexistent, no project write, **no machine read** |
| `DELETE /checkouts/:id` | 1221, 1227, 1233 | checkout nonexistent, project nonexistent, no write |
| `GET /projects/:id/members` | 1253 | no role / nonexistent |
| `POST /projects/:id/members` | 1281 | not a manager / project nonexistent |
| `PATCH /projects/:id/members/:userId` | 1311, **1316** | as above, **plus non-member target** |
| `DELETE /projects/:id/members/:userId` | 1341, **1346** | as above |
| `POST /workspaces/:id/invites` | 1367 | non-manager / nonexistent |
| `POST /workspaces/:id/auth-keys` | 1417 | non-manager / nonexistent |
| `GET /workspaces/:id/auth-keys` | 1451 | non-manager / nonexistent |
| `DELETE /workspaces/:id/auth-keys/:keyId` | 1466, **1471** | non-manager; **and a `keyId` that exists but belongs to another workspace** |
| `GET /machines/:id/sessions` | 1627 | machine existence — explicitly argued at `:1622-1624` |
| `GET /machines/:id/keys` | 1640 | machine existence, non-owner, non-sharee — `:1637` |
| `GET /machines/:id/owner` | 1671, **1673**, **1674** | machine existence, non-owner, **owner user missing**, **owner has no public key** |
| `GET /machines/:id/fence` | 1693 | machine existence, non-owner — `:1693` "uniform deny" |
| `POST /machines/:id/shares` | 1728 | machine existence, non-owner — `:1728` "uniform deny" |
| `GET /machines/:id/shares` | 1750 | machine existence, non-owner |
| `POST /enroll/machine` | 1535 | that a *present* `authorization` header was rejected rather than ignored |
| `POST /invites` | 1481 | that the route is a 410 tombstone — you must authenticate to learn that |

Additionally, three routes return **400 where 404 would be naive**, for the same
non-enumeration reason:

- `POST /auth/device/approve` — 400 `invalid request` for unknown/expired/non-pending
  `userCode` (`:633`, `:639`).
- `POST /invites/workspace/consume` — 400 `invalid invite` for unknown, used, expired,
  `owner`-roled and dangling-workspace alike (`:1392`, `:1397`).
- `POST /projects/:id/checkouts` — 400 `machine not in this workspace` for both an unknown
  machine and a real machine in another workspace (`:1189-1191`).

### A.2 Routes that return 403 — the two exceptions

| Route | Line | Status | Notes |
|---|---|---|---|
| `POST /machines/:id/key-grants` | `app.ts:1654`, `:1656`, `:1658` | **403** `forbidden` | …and **404** `not found` at `:1653` for an unknown machine. This route is a full enumeration oracle over machine ids and over workspace attachment: 404 = no such machine, 403 = exists (and, comparing `:1654` against `:1656`, whether it has a workspace at all). Every sibling `/machines/:id/*` route answers 401. |
| `PUT /workspaces/:id/archive-settings` | `archive/routes.ts:246` | **403** `forbidden` | Plus 404 at `:251` and `:260`, and 409 at `:248`. A non-manager (including a caller for a nonexistent workspace) gets 403, so existence is not disclosed by 403-vs-404; what *is* disclosed, uniquely among workspace routes, is "your token is valid but you are refused". |

### A.3 The 409s that are refusals, not conflicts

Easy to mistake for concealment when porting; they are deliberate and they carry a
`forbidden`/state body rather than an `unauthorized` one:

- `POST /workspaces/:id/members` `:993`, `PATCH …/:userId` `:1038`, `DELETE …/:userId` `:1083`
  — **409 `{"error":"forbidden"}`** when the *target* is a workspace `owner`.
- `DELETE /workspaces/:id` `:933` — 409 `workspace has machines`.
- `POST /enroll/machine` `:1552` — 409 `key already enrolled`.
- `PUT …/archive-settings` `routes.ts:248` — 409 `archive storage not configured`.

---

## B. Rule classes

### B.1 The ten as stated — what is wrong or imprecise

| # | Class as given | Verdict | Correction |
|---|---|---|---|
| 1 | `canManageProject` | **Correct, incomplete** | It is `canManage(workspaceRole) ∨ canManage(projectMemberRole)` (`app.ts:262-270`). Two things must be added: (a) the `workspaceId` argument is always the **row's** `project.workspaceId`, never the path parameter (`:1156`, `:1280`, `:1310`, `:1340`); (b) the project-member role **could be `"owner"`** while `OrgProjectMemberRequest` used the unclamped `WorkspaceRole`, which made this predicate self-grantable within a project; issue #102 clamped that schema to `RedeemableRole`, so a project-member row now tops out at `admin`. See §C-4. |
| 2 | self-machine bypass | **Imprecise** | It is not a general bypass. It applies to exactly **four** routes — `/machines/:id/sessions` (`:1625`), `/owner` (`:1669`), `/fence` (`:1691`), `GET /shares` (`:1748`) — and means *a **machine-kind** principal whose `id` equals the path id*. On `/machines/:id/keys` (`:1634`) and `POST /machines/:id/shares` (`:1725`) a machine principal is refused outright, and on `GET /machines` the "bypass" is inverted into a **restriction** (`:1604-1606`: a machine sees only itself). |
| 3 | owner-only | **Imprecise — needs renaming** | Every instance is **machine-owner-only** (`/owner` `:1670`, `/fence` `:1692`, `GET /shares` `:1749`, `POST /shares` `:1728`). There is **no workspace-owner-only route among the 40**: `owner` and `admin` are indistinguishable everywhere because every workspace gate is `canManage`. The only place `owner` differs from `admin` is as a **target** (the 409s of §A.3) and as a *forbidden value* in mint schemas. |
| 4 | sharee-or-owner | **Correct, one route** | `GET /machines/:id/keys` only (`:1638-1639`). Its defining property is that it **bypasses `effectiveRole` entirely**, so workspace membership grants nothing — which is the divergence in §C-1, not an incidental implementation detail. |
| 5 | grantee-or-manager | **Correct, incomplete** | `POST /machines/:id/key-grants` is a **conjunction**: `canWrite(workspaceRole)` (`:1656`) **and** `self-grantee ∨ owner ∨ admin` (`:1657`). The manager half is written inline as `role === "owner" \|\| role === "admin"` rather than `canManage(role)` — equivalent today, and a port using `canManage` is faithful. The scope is the **workspace**, not the machine. |
| 6 | owner-target refusal | **Correct, and its absence was the finding** | Present on all three workspace-member routes (`:992`, `:1037`, `:1082`); **was absent on all three project-member routes**, and is now present there too (issue #102). §C-4. |
| 7 | redeemable-role clamp | **Correct, understated** | It exists at **three** independent sites and the port needs all three: **mint** (schema, protocol `relay.ts:460`/`:464`/`:519`/`:527`), **redemption in the store** (`store-prisma.ts:1985-1986`, checked *before* the invite is burned), and **redemption in the handler** (`app.ts:1564`, where a bad key still enrols the machine but grants no membership). It is **not** the same rule as the `role === "owner" → 400` clamp on workspace-member writes (`:976`, `:1023`), which is a distinct hand-written check on a schema that permits `owner`. |
| 8 | uniform 401 concealment | **Wrong as stated — it is not uniform** | Two routes break it: `POST /machines/:id/key-grants` (403 + 404) and `PUT /workspaces/:id/archive-settings` (403 + 404 + 409). See §A.2. Stating the class as "uniform" is exactly how a port would normalise the two exceptions away or, worse, normalise the other 28 towards them. |
| 9 | row-level collection filtering | **Correct, incomplete** | The filters are: `GET /machines` (per-row `canRead`, in the handler, `:1608-1611`); `GET /org` + `GET /workspaces` (membership join in the store, `:1704`); `GET /machines/:id/keys` (grantee predicate in the store, `:1173`); `GET /workspaces/:id/auth-keys` (workspace predicate in the store, `:2069`); `GET /machines/:id/shares` (derivation, `effective-role.ts:61-86`). Two *non-authorization* row drops must also be reproduced or the payloads differ: member rows with an unresolvable `User` are dropped silently (`:961-964`, `:1258-1263`). And `GET /users` (`:1699`) is the one collection with **no** filter at all. |
| 10 | credential-flow preconditions | **Correct** | Sites: `incrementAuthKeyUses` (**:2099-2117** — revoked/expiry/maxUses in one conditional UPDATE), `consumeWorkspaceInvite` (**:1980-2022** — redeemable-role, single-use, expiry, no-role-rewrite), `approveDeviceAuthRequest` / `consumeDeviceAuthRequest` (**:2148**, **:2174** — status + expiry in a transaction), plus the handler-side TTL clamp at `app.ts:1425-1428`. The essential property is that the handler's copies of these checks are **advisory** and the store's are **authoritative**; a Go port that keeps only the handler copy reintroduces the exact race documented at `:2084-2098`. |

### B.2 The eleventh class you are missing — **token-layer authorization** (`auth.ts`)

This is the answer to "authorization logic that is neither in the handler nor in
`effective-role.ts`", and it is the highest-consequence omission because it applies to **all 40
routes at once** and is invisible from `app.ts`.

`RelayAuth.checkToken` (`auth.ts:207-235`) does four authorization jobs that no handler repeats:

1. **Revocation via the authorization-epoch floor** (`:214-227`). Every principal has a floor
   (`EpochFloor.floorFor`, `:55-65`); a token whose `aze` is below it, **or which lacks `aze`
   once a floor exists**, is rejected → the route sees `principal === null` → 401. Two fail-closed
   subtleties the port must copy: a non-safe-integer `aze` is treated as **absent**, not compared
   (`:217`), and a non-safe-integer *floor* rejects outright rather than being read as "no
   revocations" (`:223`). A Go relay that ports the 40 handlers but not this loses revocation on
   every one of them, silently, with all tests green.
2. **Audience separation of user and machine credentials** (`:283-295`). A machine token carries
   `cadre-relay-uplink` and must **not** carry `cadre-relay`, and vice versa — stated as a pair
   precisely so `aud: [both]` is not a machine token that satisfies every user-audience check.
   This is what makes `readUserPrincipal`'s one-line `kind === "user"` test sound.
3. **Algorithm pinning** (`:241-256`): the header's `alg` *selects* a verifier and is never
   trusted; HS256 goes only to the symmetric secret, EdDSA only to the JWKS, `acceptHs256`
   can retire the former, and an EdDSA token with no `kid` is rejected before key lookup
   (`:262`).
4. **Issuer pinning** on the asymmetric path (`:279`).

Name it **credential-validity authorization**, and treat it as a precondition row that belongs
implicitly above every route in §1.

### B.3 Further classes found, ranked by porting risk

**Twelfth — cross-scope containment checks (handler-only).** Path parameter vs body parameter vs
the row's own parent. These are authorization decisions that no store method re-derives:

- `DELETE /workspaces/:id/auth-keys/:keyId` — key must be in `listAuthKeys(:id)` (`:1469`);
  `revokeAuthKey` (**:2074**) has no workspace predicate.
- `POST /machines/:id/key-grants` — `grant.machineId === :id` (`:1651`); `upsertKeyGrant`
  (**:1152**) validates nothing.
- `POST /projects/:id/checkouts` — `machine.workspaceId === project.workspaceId` (`:1189`);
  `createCheckout` (**:1834**) validates nothing.
- `canManageProject` call sites — the workspace argument comes from the fetched row, never the
  path (`:1156`, `:1280`, `:1310`, `:1340`).

**Thirteenth — schema-level privilege bounds.** Authorization expressed as a Zod refusal, so it
never reaches a handler and is invisible to a reader of `app.ts`: `RedeemableRole`
(`relay.ts:460`) on invites and auth keys, `ShareRole` excluding `owner` (`:337`),
`maxUses ≤ INT32_MAX` (`:528`), `ttlSeconds ≤ AUTH_KEY_MAX_TTL_SECONDS` (`:529`). A Go port with
hand-rolled JSON binding loses all of these unless they are re-stated.

**Fourteenth — derived and propagated authorization.** Authorization that leaves the request:
`computeMachineShares` (`effective-role.ts:61-86`) is a *computed* answer to "who may talk to
this machine", served by `GET /machines/:id/shares` and pushed to daemons; the `share` events
emitted by `POST/PATCH /workspaces/:id/members` (`:1002-1011`, `:1052-1061`) and
`POST /machines/:id/shares` (`:1736`) change a daemon's `setDefaultRole` *and* re-derive the
grantee's live socket rooms (`live-core.ts:310-327`); the `org member.changed` events
(`:1012`, `:1062`, `:1087`, `:1576`) drive `resyncVisibility` (`live-core.ts:346-360`). The
`userIds` argument of `emitOrg` is itself an authorization decision — who is allowed to learn
that this happened.

**Fifteenth — infrastructure-level guards registered on the app, applying to all 40.** I searched
for hooks, `preHandler`, decorators and plugin guards; the complete inventory is:

- `app.addHook("onRequest", …)` at **`app.ts:302-304`** — sets `x-request-id`. **Not
  authorization.** It is the only `addHook` in `packages/relay/src`.
- `app.setErrorHandler` at **`:336-353`** — converts a writer-generation refusal into **503 +
  `Retry-After: 1`** with `code: "writer_generation_fenced"`. I checked which store methods can
  raise it (`identityWrite` call sites, `store-prisma.ts:794, 883, 903, 916, 1187, 1213, 1224,
  1239, 1256, 1260, 1286, 1291, 1299, 1324, 1352, 1646, 1662`) — **none of the 40 routes reaches
  one**, so no route in this matrix can currently answer 503. The handler must still exist in the
  port because it is registered app-wide.
- `@fastify/rate-limit` at **`:360`**, global, `max: 100 / 1 minute`. **It is keyed by
  `request.ip`, not by identity** — there is no identity-tied rate limiting anywhere in this
  surface. `request.ip` is governed by `trustProxy`, defaulting to `false` (`:294`, with the
  reasoning at `:290-293`: with `trustProxy` on and no proxy in front, a caller names its own
  rate-limit bucket). The only exemption is `GET /health` (`:427`). This matters for two routes
  in the matrix whose only brute-force defence is the limiter: `POST /auth/device/approve`
  (40-bit `userCode`) and `POST /enroll/machine` (auth-key token).
- **No `preHandler`, no `decorate`, no per-route `config` other than `/health`'s
  `rateLimit: false`.** All authorization is inside handler bodies.

---

## C. Divergences and suspected bugs

Ranked by consequence. Each needs an explicit decision: **reproduce** or **fix** in the port.

### C-1. `/machines/:id/sessions` and `/machines/:id/keys` claim to share a ladder and do not

> **Resolved** (issue #104 item 4): **both ladders kept, the comment corrected.** `app.ts`'s
> comment on `/sessions` now states the difference and why — a key grant is addressed to a
> *person*, so only that person's own relationship to the machine may produce it, while a session
> id is addressed to nobody and is what a workspace member needs to find the work. The divergence
> is now pinned by a test (`app.test.ts`, "admits a workspace admin to a machine's sessions and
> refuses them its key grants"), so a port that unifies them fails rather than silently leaks or
> hides. Everything below describes the state before that fix.

`app.ts:1622` says *"Same ladder as `/machines/:id/keys`"*. It is not the same ladder:

- `/sessions` (`:1626-1627`) → `canRead(effectiveRole(principal.id, { machineId: id }))`, which
  **includes workspace membership** via the fall-through at `effective-role.ts:21`.
- `/keys` (`:1638-1639`) → `machine.ownerUserId === principal.id ∨ findShare(...) !== null`,
  which **excludes workspace membership entirely**.

So a workspace `admin` who is neither the machine's owner nor an explicit sharee gets **200 with
the session list** and **401 on the key grants**. Also `/sessions` admits a machine principal for
itself (`:1625`) while `/keys` refuses every machine principal (`:1634`).

Both behaviours are defensible (key grants are addressed to a person; session ids are not), but
the comment asserts a parity that does not exist, so a port written from the comments will
"unify" them and either leak grants to workspace members or hide sessions from them.
**Decision required.**

### C-2. `POST /machines/:id/key-grants` is a machine-enumeration oracle

> **Resolved** (issue #104 item 2): **unified to 401.** All four refusals — unknown machine, no
> workspace, caller outside the workspace, foreign grantee — now go through `sendUnauthorized`, so
> the route matches every sibling `/machines/:id/*` route and the oracle is gone. The two 400s for
> a malformed or mismatched body stay 400: they describe the request, which the caller already
> holds. **The port must reproduce the fixed behaviour.** Two `app.test.ts` expectations changed
> from 403 to 401 with it, and a new test asserts the three machine-shaped refusals are
> byte-identical rather than merely all-401.

`:1653` answers **404** for an unknown machine and `:1654`/`:1656`/`:1658` answer **403**. Every
other `/machines/:id/*` route answers a uniform 401 *specifically so this cannot happen*
(`:1622-1624`, `:1637`, `:1693`, `:1728`). With one valid user token a caller can probe machine
ids, learn which exist, and learn which have a workspace attached. **Suspected bug**, and the
cheapest to fix in the port — but fixing it changes an observable status code, so it must be a
decision rather than a silent correction.

### C-3. `PUT /workspaces/:id/archive-settings` breaks the workspace 401 convention

> **Resolved** (issue #104 item 3): **unified to 401, this route only.** The convention that
> applies is the route *family*, not the file — it is a `/workspaces/:id*` route, and the other
> ten answer 401. The archive's own routes keep 403/404: they are addressed by session or chunk
> id, which the caller already holds, so there is no existence to conceal. `archive/routes.ts`
> carries a comment saying why it now differs from its file-mates, and noting that the split stops
> looking like an inconsistency once the route moves to `cadre-api` with the rest of
> `/workspaces/*`. **The port must reproduce the fixed behaviour.**

`archive/routes.ts:246` answers **403** where all ten other `/workspaces/:id*` routes answer 401.
The existence leak is limited (a nonexistent workspace also yields 403, since `effectiveRole`
returns `null`), but the "valid token, refused" signal is unique to this route. The archive
routes as a family use 403/404 (`:279`, `:281`, `:305`, `:324`, `:364`, `:403`, …), so this is a
**file-level convention collision**, not an isolated slip. Decide whether the Go port keeps two
conventions or unifies — and if it unifies, which way.

### C-4. Project-member routes are missing both owner guards that workspace-member routes have

> **Resolved in the TypeScript relay** (issue #102). `OrgProjectMemberRequest.role` is now
> `RedeemableRole`, so `owner` is a 400 on `POST` and `PATCH`; all three project-member routes
> refuse an `owner` **target** with 409; and `POST` requires the target to be a member of the
> project's workspace (400 `user not in this workspace`). **The port must reproduce the fixed
> behaviour, not the behaviour described below** — which is kept as the statement of what was
> wrong and why. Everything from here to the end of §C-4 describes the pre-fix code.

Compare:

| | workspace members | project members |
|---|---|---|
| body `role === "owner"` | **400** (`:976`, `:1023`) | **accepted** — `OrgProjectMemberRequest.role` is the full `WorkspaceRole` (protocol `relay.ts:482-485`) |
| existing target is `owner` | **409** (`:992`, `:1037`, `:1082`) | **no check** (`:1289`, `:1324`, `:1349`) |

Consequences, all reachable by anyone satisfying `canManageProject` (`:262-270`):

1. Write a `WorkspaceProjectMember{role:"owner"}` row. `effectiveRole` returns it verbatim
   (`effective-role.ts:24-25`), so the target gets `canManage` on the project — enough to delete
   the project (`:1148`), rewrite its members, and write checkouts.
2. Demote or delete an existing project `owner`; the workspace-member routes forbid exactly this.
3. The target **need not be a member of the workspace** (no such check at `:1284`), and
   `GET /users` (§C-6) hands any authenticated caller the whole relay's user list to pick from.
   That user then has `canRead`/`canWrite` on the project and its member list while remaining
   invisible in `GET /workspaces/:id/members` and absent from their own `GET /org`.

I could not find any comment or test asserting that project `owner` is intended, and the
`RedeemableRole` rationale (`relay.ts:451-459`) argues the opposite for every other credential.
**Suspected bug.** If the port reproduces it, say so; if it fixes it, existing project-member
rows carrying `owner` need a decision too.

### C-5. Checkout create and checkout delete disagree about the machine

> **Resolved** (issue #104 item 5): **kept as-is, documented and pinned.** A checkout is the
> project's own record of where its code sits, so removing a stale row is a project act — the
> machine may have moved workspace, been deleted, or never have been visible to the person tidying
> up, and none of that should strand the row. Creating one points the project at a *host*, which
> is a claim about that host. Both routes now carry the argument in a comment, and
> `org.routes.test.ts` pins the consequence ("lets a project writer delete a checkout on a machine
> they may not create one on"), so a port that tidies it in either direction fails.

`POST /projects/:id/checkouts` requires **both** project `canWrite` (`:1184`) **and** machine
`canRead` (`:1193-1195`) **and** workspace containment (`:1189`).
`DELETE /checkouts/:id` requires only project `canWrite` (`:1226`).

So a project `member` with no relationship to a machine — or one downgraded to `viewer` on it by
an `observer` share — cannot create a checkout on it but can delete an existing one. Probably
deliberate (deletion is a project-scoped bookkeeping act) but it is unstated, and the asymmetry
is the kind a port "tidies up" in either direction. **Decision required.**

### C-6. `GET /users` has no tenancy filter and accepts machine tokens

`:1699-1707` returns **every user on the relay** with `displayName` and live online status, to any
principal — including a machine uplink token. `GET /machines` was explicitly narrowed for exactly
this reason: *"Previously every enrolled user saw every machine on the relay, which on a shared
deployment leaks the names and liveness of other tenants' hosts to anybody who can log in"*
(`:1582-1592`). The same argument applies verbatim to users, and the directory is the input to
`POST /workspaces/:id/members` and `POST /projects/:id/members`. **Suspected bug / unfinished
tenancy work.** Note that narrowing it in the port would break the member-picker UI unless a
scoped replacement lands with it.

> **Resolved — #104 item 1, decided by the repo owner.** Narrow to the users the caller shares a
> workspace with; refuse machine principals. In the port that is `org.ListUsersVisibleTo` behind
> `RequireUser`, and the unscoped read is deleted rather than left unused.
>
> **The member-picker caveat above turned out not to bite.** Surveyed at this commit: no client in
> this repo has a workspace- or project-member picker. `POST /workspaces/:id/members` and
> `POST /projects/:id/members` have no UI or CLI consumer at all — they are reachable only by
> hand. The two things that *do* read `GET /users` are `SharePanel` via `relay/shares.ts:45`,
> which is a **machine**-share picker, and the CLI's `cadre users`, which is not a picker at all
> but a directory *print* (`cli.ts:1291`, sharing a code path with `cadre share`). `SharePanel`
> survives unchanged, because `POST /machines/:id/shares` is owner-only and refuses a sharee with
> no public key, so sharing a machine with somebody you have no workspace in common with was never
> a supported flow. `cadre users` keeps working and simply prints less — a behaviour change, and
> the intended one.
>
> Bringing in somebody you share no workspace with is `POST /workspaces/:id/invites` +
> `POST /invites/workspace/consume`. That case is **not servable by a directory** at all, narrowed
> or wide: the invitee is by definition someone the inviter cannot already see, so a picker could
> not have listed them either. The narrowing therefore removes no reachable flow.
>
> **What the narrowing does *not* close, recorded rather than claimed shut.** Two inference
> channels survive, both judged acceptable rather than overlooked:
>
> 1. **Within the shared scope, the directory is still a directory.** A co-member's
>    `displayName`, `online` flag and relative account age (`ORDER BY "createdAt" ASC`) are all
>    observable, and polling shows when somebody enters or leaves a workspace the caller shares —
>    though not which one. That is the point of the route; the scope is the control, not the
>    payload.
> 2. **`POST /workspaces/:id/members` remains a user-*existence* oracle for a workspace manager.**
>    `setWorkspaceMember` (`server/org_writes.go:962`) answers **400** for a target id that does
>    not exist and proceeds (200, or 409 for an owner target) for one that does. A manager can
>    therefore test a user id they already hold. What the narrowing removes is the *seed*: ids are
>    cuids resting on 60 bits of `crypto/rand` (`internal/cuid`), so with `GET /users` no longer
>    handing over the list, there is nothing to feed the oracle. This is the sense in which #104
>    item 1 reduces #102 — the probe survives, the enumeration does not. Changing that 400 is a
>    separate decision and is deliberately **not** made here: the matrix records it as reproduced
>    relay behaviour, and #104's other items stay open.

### C-7. `DELETE /workspaces/:id/auth-keys/:keyId` — containment exists only in the handler

`revokeAuthKey` (**store-prisma.ts:2074-2082**) is `updateMany where: { id }` with no workspace
predicate; the only thing preventing a manager of workspace A from revoking workspace B's key is
the handler's list-scan at `app.ts:1469`. A natural Go repository (`RevokeAuthKey(ctx, keyID)`)
reproduces the store and drops the guard. **Highest-probability porting hole in the whole
document** — the store method looks complete on its own and it is not.

Contrast `listAuthKeys` (**:2067-2072**), which *is* workspace-scoped, so the read path is safe
and only the write path depends on the handler.

### C-8. Share precedence downgrades workspace managers, and only the machine owner is protected

> **Partly resolved** (issue #103 / #104 item 6): **the missing revocation path now exists.**
> `DELETE /machines/:id/shares/:userId` (owner-only, uniform 401) and `store.deleteShare` were
> added, so an `observer` share is no longer permanent short of a database edit. It does not emit
> a bare revocation: removing a share does not remove workspace membership, so it re-derives the
> caller's remaining role for that machine and emits `share` or `share.revoked` accordingly.
> **The precedence question below is untouched and still open** — `Share` still outranks ownership
> and workspace membership, and `effective-role.test.ts` still pins it.

`effective-role.ts:16-20` consults `Share` **before** ownership and before workspace membership,
and `effective-role.test.ts:53-63` pins that an `observer` share turns a workspace `admin` into
`viewer` for that machine. `POST /machines/:id/shares` blocks the machine owner from being
self-shared — *"self-share would downgrade the owner"* (`app.ts:1734`) — but blocks nobody else.

So a machine owner can `POST` an `observer` share naming the **workspace owner** and thereby
revoke that person's `canWrite` on the machine scope (checkout creation `:1193`, and `canRead`
gates elsewhere). Whether that is a feature (a machine belongs to its enroller) or a privilege
inversion (a workspace owner outranks everyone) is a product decision the code has not made
explicitly. There is also **no revocation path**: no `DELETE /machines/:id/shares` and no store
method for it (`live-core.ts:320-324` says so in as many words), so the downgrade is permanent
short of a database edit. **Decision required; reproduce as-is unless told otherwise, because a
test pins it.**

### C-9. Removing a workspace member never tells the daemon

> **Resolved** (issue #103). `DELETE /workspaces/:id/members/:userId` now re-derives the removed
> user's role on every machine in the workspace and emits `share` (an explicit `Share` or
> ownership survived) or the new `share.revoked` (nothing did). `live-core.ts` forwards it to the
> uplink; `forwarder.ts` drops the user from the key-grantee map and calls the new
> `manager.revokeDefaultRole`, whose entry is `null` rather than deleted — a bare `delete` would
> have made `effectiveRole`'s `?? "collaborator"` fallback *promote* a revoked observer.
> Reconciliation on reconnect became subtractive too, covering events missed while disconnected
> and relays too old to send one, with live events winning over the unversioned snapshot they
> race. Also settles §D-3: the daemon does treat `setDefaultRole` as authoritative, so this was a
> security fix rather than a cosmetic one. **The port must reproduce the fixed behaviour.**

`POST` and `PATCH /workspaces/:id/members` fan a `share` event out to every machine in the
workspace (`:1002-1011`, `:1052-1061`), which reaches the daemon uplink and sets that user's
default role (`live-core.ts:310-312`). `DELETE /workspaces/:id/members/:userId` (`:1086-1088`)
emits **only** `org member.changed`. That does re-derive the user's relay-side rooms
(`live-core.ts:355-358`), so they stop receiving registry events — but the daemon keeps the role
it was last told. `live-core.ts:320-324` acknowledges the gap in the abstract (*"when a
revocation route is added (there is none today…)"*) without noting that member **removal** is
already such a route. **Suspected bug**; the relay-side half of the revocation works and the
daemon-side half does not.

### C-10. `GET /machines/:id/fence` has an unreachable 404 that a port will make reachable

`getMachineFence` returns `null` **only when the machine row is absent**
(`store-prisma.ts:1076-1084`); a machine that has never claimed a lease returns the
`UNCLAIMED_FENCE` defaults (`:157-161`). Since the handler already fetched the machine at
`:1688`, the 404 at `:1695` cannot fire outside a delete race. A Go implementation that models
the fence as a nullable row and 404s on "no fence row" will 404 for every machine whose daemon
has never connected — where TypeScript returns `fenceEpoch: 0, fenceWriterId: null,
fenceConflictCount: 0`. **Behavioural trap, not a bug in the original.**

### C-11. Three routes read the database before they authenticate

`GET /machines/:id/owner` (`:1664-1666`), `GET /machines/:id/fence` (`:1686-1688`) and
`GET /machines/:id/shares` (`:1744-1746`) call `findMachine` **before** evaluating the principal,
which may be `null`. The verdict is still correct (an anonymous caller fails the predicate and
gets 401), but an unauthenticated request costs a database round trip, and on `/shares` the
`computeMachineShares` fan-out — several more reads — is only avoided by ordering. Every other
route in the matrix returns 401 before touching the store. **Low severity; worth not
reproducing.**

### C-12. `POST /auth/device/start` can 500 on a `userCode` collision

`createDeviceAuthRequest` (**store-prisma.ts:2119-2136**) has no unique-collision retry, while
`createWorkspaceInvite` (**:1954-1978**) retries `INVITE_CODE_ATTEMPTS` times on `P2002` for
exactly this reason. `userCode` is 8 symbols over a 32-symbol alphabet (`app.ts:163`,
`:170-177`) drawn from `randomBytes` with a modulo bias, and the column is unique
(`findDeviceAuthRequestByUserCode` uses `findUnique`, **:2138**). Collisions are rare but the
failure mode is a 500 rather than a retry. Not an authorization defect; flagged because the port
will decide the retry policy either way.

### C-13. Two spellings of the same admission check

`readUserPrincipal` (`app-helpers.ts:24-27`) is used by 33 of the 40; `readBearerPrincipal` plus
an explicit `principal.kind !== "user"` is used by `POST /invites` (`:1479-1482`),
`GET /machines/:id/keys` (`:1634`) and `POST /machines/:id/shares` (`:1725`). **Behaviourally
identical** — both end in `sendUnauthorized` — so this is a style divergence, recorded only so
the port does not read significance into it. The genuinely different admission checks are
`readBearerPrincipal` with **no** kind filter (`GET /machines` `:1595`,
`GET /machines/:id/sessions` `:1616`, `GET /users` `:1700`, `GET /ice-servers` `:1710`) and the
three optional-chained routes of C-11, which admit `null`.

---

## D. Things I could not determine from the source

Stated explicitly rather than guessed:

1. ~~**Whether project-member `role: "owner"` is intentional** (§C-4). No comment, no test, and no
   schema bound either way. `RedeemableRole`'s rationale argues against it; the code permits it.~~
   **Settled: it was not intentional.** Issue #102 fixed it in the TypeScript relay — the schema
   bound, the owner-target refusals and the workspace-membership requirement now all exist, with
   tests. See the note at the head of §C-4.
2. **Whether the `/sessions` vs `/keys` ladder difference is intentional** (§C-1). The comment
   at `:1622` asserts they are the same, which is false, so the comment cannot settle it.
3. ~~**What the daemon does with a stale `setDefaultRole` after member removal** (§C-9). That is
   `packages/adapter`/`cadred` behaviour, outside the five files in scope, and I did not read it.~~
   **Settled: authoritative.** `SessionManager.machineRoleFor` reads `defaultRoles` directly and is
   the resolver `FsAuthorizer` uses, and the session-scoped guards read the same map — nothing
   re-checks with the relay. A stale role therefore survived until the daemon restarted, which made
   §C-9 a security fix. Fixed under issue #103; see the note there.
4. **Whether any of the 40 routes can be reached with an `aze`-bearing `cadre-api` token today.**
   `EpochFloor` is wired through `RelayAuth` (`auth.ts:164-177`) and fed by
   `LifecycleOutboxConsumer` (`lifecycle-outbox.ts`, not read); whether a deployment currently
   configures it decides whether §B.2's revocation path is live or dormant. The port needs it
   either way.
5. **The exact `request.ip` semantics under the production proxy.** `trustProxy` defaults to
   `false` (`app.ts:294`) and is set from config (`config.ts`, not read), so I cannot say what
   the rate-limit key actually is in the deployed relay — only what the default is.
