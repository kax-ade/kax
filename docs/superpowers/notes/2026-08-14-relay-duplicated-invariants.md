# Relay invariants enforced in more than one place

**Date:** 2026-08-14
**Scope:** `packages/relay/src` (package `cadre-relay`)
**Purpose:** input to the TypeScript → Go port. This is a reading exercise, not a refactor:
nothing here is a bug report and nothing here should be de-duplicated in the TypeScript.

## Why this document exists

The relay's test suite is being used as the acceptance oracle for a Go reimplementation. A
single-site mutation sweep found that removing the auth-key `revokedAt` check kept the whole
suite green — it needed **two** sites, `app.ts` and `store.ts`, before a test went red. That is
not a gap in the tests. It is a property of the code: the rule is written down twice, so
deleting one copy changes no observable behaviour, and a test cannot distinguish "enforced
once" from "enforced twice".

This matters for a port in a specific way:

> A Go rewrite naturally implements each rule **once**. The oracle cannot tell it that the rule
> was previously enforced at two layers, so the redundancy is silently dropped — and with it the
> defence-in-depth, the atomicity, or (worse) the *only* copy that was actually load-bearing
> under concurrency.

Three failure modes follow, and each entry below is tagged with the one that applies:

- **[REDUNDANT]** — both copies agree and either alone is sufficient. Losing one is harmless
  for correctness but makes future mutation testing of the survivor mandatory, because the
  oracle currently proves nothing about it.
- **[ATOMICITY]** — the outer copy is a pre-check and the inner copy is the transactional
  one. Keeping only the outer copy introduces a race that no existing test can observe.
  Getting this backwards during a port is how a single-use credential becomes multi-use.
- **[DIVERGENT]** — the copies do **not** agree today. The port must choose, and choosing by
  reading the more convenient copy will change behaviour.

Counts: **25 distinct invariants** are enforced in more than one place, across **four axes** of
duplication. Line numbers are as of commit `1e31f8e` plus the test-only changes of this branch;
`app.ts` and the two store files have not been modified.

---

## Axis 1 — route handler *and* store method

The dangerous axis: the two copies live in different layers, so neither file alone looks
redundant, and a mutation at either site survives the suite.

| # | Invariant | Sites | Tag |
|---|---|---|---|
| 1 | **Auth-key redeemability**: not revoked, not expired, uses below `maxUses` (with `0` = unlimited) | `app.ts:1448-1455` (route pre-check) · `store.ts:1493-1501` (`incrementAuthKeyUses`) · `store-prisma.ts:1969-1987` (conditional `updateMany`, count-checked) | **[ATOMICITY]** — this is the measured case. The Prisma copy is the only one that makes "single use" true under concurrent redemption; the route copy is what every test observes. |
| 2 | **Device-auth approvability**: not expired, `status === "pending"` | `app.ts:539` (route pre-check) · `store.ts:1541` · `store-prisma.ts:2021` | **[ATOMICITY]** — two admins approving the same user code concurrently. |
| 3 | **Device-auth consumability**: not expired, `status === "approved"` | `app.ts:478` (expiry) + `app.ts:484` (status branch) · `store.ts:1554-1557` · `store-prisma.ts:2044-2047` | **[ATOMICITY]** — a polling loop is *expected* to retry, so double-consumption is the ordinary case, not an edge case. |
| 4 | **Refresh-token usability**: not revoked, not expired | `app.ts:414` (route pre-check, both halves) · `store-prisma.ts:1531-1540` (`revokeRefreshToken` refuses an already-revoked row inside a transaction) · **absent from `store.ts:1190-1194`** | **[DIVERGENT]** + **[ATOMICITY]** — see "Asymmetries worth a decision" below. |
| 5 | **Archive chunk key-epoch match**: a chunk may only be registered/confirmed against the archive's `currentKeyId` | `archive/routes.ts:438-441` (explicitly commented "Fast rejection; the authoritative check is inside `registerArchiveChunk`") · `store.ts:1068` (register) and `store.ts:1106` (confirm) · Prisma equivalents | **[ATOMICITY]** — the comment in the route is the clearest statement in the codebase of why this axis exists; a port that keeps only the route copy lets a rotation land between check and write. |
| 6 | **Confirmed chunks are immutable** | `archive/routes.ts:467` (`CHUNK_ALREADY_CONFIRMED`) · `store.ts:1074` (register returns the existing row untouched) · `store.ts:1103` (confirm returns early) · Prisma equivalents | **[REDUNDANT]** — the store enforces it; the route only translates it into a status code. |
| 7 | **Only a redeemable role may be granted by redeeming a credential** (`owner` never is) | protocol `RedeemableRole` via `store.ts:198-200` · mint-time refusals `app.ts:883`, `app.ts:930`, and the `AuthKeyCreateRequest`/`WorkspaceInviteRequest` schemas · redemption-time re-checks `app.ts:1471` (enroll), `store.ts:1430` (invite), `store-prisma.ts:1856` (invite) | **[REDUNDANT]**, deliberately — `store.ts:1428-1430` and `store-prisma.ts:1852-1854` both carry a comment saying a mint-time bound is not a bound, because rows predating it exist. The redundancy here is a documented decision and the port must keep it. |

## Axis 2 — the same rule in both store implementations

`InMemoryRelayStore` (`store.ts`) and `PrismaRelayStore` (`store-prisma.ts`) each carry their
own copy of every store-level rule. Almost the entire test suite runs against the in-memory
store; the Prisma copies are covered only by the DB-live tests. A Go port will have one store,
so each pair must be reconciled deliberately rather than by transcribing whichever was read
first.

| # | Invariant | In-memory | Prisma | Tag |
|---|---|---|---|---|
| 8 | Workspace-invite consumability: unused and unexpired | `store.ts:1427` | `store-prisma.ts:1858-1863` | **[ATOMICITY]** — in-memory reads then writes; Prisma uses a conditional `updateMany` + count check. |
| 9 | Email-verification consumability: unconsumed and unexpired | `store.ts:1174` | `store-prisma.ts:1503` | [ATOMICITY] |
| 10 | Legacy invite consumability: right kind, unused, unexpired | `store.ts:716` | `store-prisma.ts:894-908` | [ATOMICITY] |
| 11 | Key-rotation idempotency: one `operationId` bumps `currentKeyId` at most once | `store.ts:1030-1038` | `store-prisma.ts:1290-1320` (Serializable transaction, with the `NULL` branch spelled out) | **[ATOMICITY]** — the Prisma copy's comment explains that `not: operationId` alone misses a `NULL` column; that subtlety exists in only one of the two. |
| 12 | Fence-claim ordering (epoch/writer last-writer-wins) | `store.ts:743` | `store-prisma.ts:940` | **[REDUNDANT]** — best-practice case: the *decision* is a shared pure function (`fence.ts:39 decideFenceClaim`), so only the surrounding transaction is duplicated. This is the shape the other entries should be ported into. |
| 13 | Workspace-deletion cascade set (which dependent rows go) | `store.ts:1241-1266` | `store-prisma.ts:1595-1630` | **[DIVERGENT]** in detail: Prisma also clears `session.workspaceId`; in-memory does not model it. Neither clears the workspace's auth keys. Unreachable today because `app.ts:838-841` refuses to delete a workspace that still has machines. |
| 14 | A revoked device is not a credential, and its public key resolves to nobody | `store.ts:588` (`copyUser`), `store.ts:620` (`findUserByPublicKey`), `store.ts:816` (`findDeviceByPublicKey`) | `store-prisma.ts:104`, `692`, `746`, `762`, `770`, `1075` | **[DIVERGENT]** by call site — see "Asymmetries worth a decision". |
| 15 | Bootstrap admin only when no user exists | `store.ts:597-598` | Prisma `bootstrapAdmin` | [REDUNDANT] |
| 16 | Device-auth **deniability** (not expired, `status === "pending"`) | `store.ts:1547-1550` | `store-prisma.ts:2031-2034` | **[REDUNDANT]** and *unreachable*: `denyDeviceAuthRequest` has **no caller anywhere in the repo** — no HTTP route, no test. Two implementations of a rule nothing invokes. A port should decide whether the deny flow is wanted before transcribing it. |

## Axis 3 — the same rule at several sites within one layer

Cheaper to lose (a port that factors these into one helper is an improvement), but each site is
an independent chance to get the predicate wrong, and the oracle only covers the sites a test
happens to drive.

| # | Invariant | Sites | Tag |
|---|---|---|---|
| 17 | **A workspace's owner membership cannot be rewritten or removed** (409) | `app.ts:899` (POST members) · `app.ts:944` (PATCH member) · `app.ts:989` (DELETE member) | **[REDUNDANT]** across sites, but there is **no store-level constraint at all** — `upsertWorkspaceMember` and `removeWorkspaceMember` will happily demote or delete an owner. All three copies are route-layer, so a port that moves member mutation to a store method must carry the rule with it. |
| 18 | `role: "owner"` is rejected in a member-mutation body (400) | `app.ts:883` · `app.ts:930` | [REDUNDANT] |
| 19 | **Manage-tier gate** (`canManage`) | `app.ts:814, 834, 889, 936, 981, 1273, 1323, 1357, 1372` · `app.ts:263, 268` (`canManageProject`) · `org-recovery.routes.ts:32` (`requireAdmin` helper) · `archive/routes.ts:190, 246, 282, 364, 517, 520, 611` | **[REDUNDANT]** across ~20 sites. The predicate itself is single-sourced (`effective-role.ts:50`), which is why the *lattice* is well tested; what is duplicated is the decision to call it, which is what this branch's new tests now pin at each site. |
| 20 | Recovery-share shape: `threshold <= totalShares` and `shares.length === totalShares` | `recovery.routes.ts:37` · `org-recovery.routes.ts:45` | **[REDUNDANT]** — byte-identical expressions in two files, neither factored out. |
| 21 | A caller may only act on **their own** devices | `app.ts:613` + `620` (recovery wraps) · `app.ts:654-655` (single wrap) · `recovery.routes.ts:66-68` (guardian shares) · `org-recovery.routes.ts:80-82` (org shares) | **[DIVERGENT]** — see below; two of the four include revoked devices in the "own" set and two do not. |
| 22 | Archive routes require `workspace.archiveEnabled === true` | `archive/routes.ts:279, 401, 426, 483` (plus the enable-time storage check at `247`) | [REDUNDANT] |

## Axis 4 — the same rule derived by two different computations

The subtlest axis: no line is copied, but two code paths independently answer the same
question. If they drift, one grants what the other refuses.

| # | Invariant | Sites | Tag |
|---|---|---|---|
| 23 | **Who may talk to a machine, at what role** | `effective-role.ts:13` `effectiveRole` — the relay's own gate, most-specific-wins over share → machine-owner → project → workspace · `effective-role.ts:61` `computeMachineShares` — the same question re-derived as a list for the daemon's `setDefaultRole`, walking workspace members then explicit shares with last-write-wins | **[DIVERGENT] by construction.** Two different traversals of one lattice, with two separate role mappings between the 4-tier and 3-tier vocabularies (`shareToWorkspaceRole` at `effective-role.ts:38`, `toDaemonShareRole` at `:43`). `computeMachineShares` also silently drops users with no `publicKey`, which `effectiveRole` does not. A port that implements the lattice once and derives the daemon list from it would be *more* correct — and would change behaviour. |
| 24 | **A client may only address a scope it was admitted to** | `live.ts:217` — `canRead` at `session.join`/`machine.join`, which grants room membership · `live.ts:247` (`frame`) and `live.ts:256` (`signal`) — re-checked as `socket.rooms.has(...)` | **[REDUNDANT]** but load-bearing in sequence: room membership is a cached authorization decision, so the join-time check is the only place the lattice is consulted and the frame-time check is the only thing that stops a frame for a scope never joined. A port needs both halves; neither alone is the rule. |
| 25 | **Auth-key lifetime cap** | protocol `AuthKeyCreateRequest.ttlSeconds` bound (caller-requested value) · `app.ts:1332-1335` clamp against `AUTH_KEY_MAX_TTL_SECONDS` (operator-configured `inviteTtlMs` default) | **[REDUNDANT]**, deliberately, and commented as such: the schema bounds what a caller may ask for, the clamp bounds what operator config can produce. Dropping either leaves a path to a decade-long enrollment secret. Both halves *are* covered by tests (`auth-keys.routes.test.ts`). |

---

## Asymmetries worth a decision (not defects being reported here)

Three entries above are **[DIVERGENT]**, meaning the duplicate copies do not agree. These need
a human decision during the port rather than a transcription:

1. **Refresh-token rotation is atomic in Prisma and not in memory (#4).**
   `store-prisma.ts:1531-1540` refuses to revoke an already-revoked token and returns `null`;
   `store.ts:1190-1194` unconditionally stamps `revokedAt`. The caller, `app.ts:419`, **discards
   the return value**, so the Prisma copy's atomicity is not currently used by anything. Under
   two concurrent `POST /auth/refresh` calls with one refresh token, both pass the `app.ts:414`
   pre-check and both mint a new pair, on either store. No test can see this — the in-memory
   store is single-threaded and the pre-check hides it. **A port must decide whether refresh
   rotation is meant to be single-use.** If it is, the fix is to check the revoke result, not to
   copy either store.

2. **"Own devices" sometimes includes revoked devices (#21, #14).**
   `app.ts:630` filters `revokedAt === undefined` when reporting devices missing a recovery
   wrap. `app.ts:613`, `app.ts:654`, `recovery.routes.ts:66` and `org-recovery.routes.ts:80` do
   not — `listDevices` returns revoked rows and those four call sites accept them. So a revoked
   device can still be named as a recovery-wrap target and can still be used to pull the
   guardian shares sealed to it. This is arguably intended (the caller is still the account
   owner, and the share is sealed to a key only they hold), but the inconsistency is not
   written down anywhere, and a port will resolve it one way or the other by accident.

3. **`denyDeviceAuthRequest` is implemented twice and called never (#16).** Decide whether the
   deny flow is in scope before writing it a third time.

## How to use this during the port

- For every **[ATOMICITY]** entry: the Go implementation needs the *inner* copy (one
  conditional write whose affected-row count is checked). The outer pre-check is optional and
  exists for the error message. Getting this inverted is invisible to the oracle.
- For every **[REDUNDANT]** entry: implementing it once is fine, but the surviving site is now
  unproven by the existing suite. Mutate it and confirm a test goes red before trusting it.
- For every **[DIVERGENT]** entry: do not transcribe. Decide, then write a test that pins the
  decision, since none exists today.
- Entry #12 (`decideFenceClaim`) is the model to follow: a pure decision function shared by
  both persistence paths, unit-tested on its own, with only the transaction duplicated.
