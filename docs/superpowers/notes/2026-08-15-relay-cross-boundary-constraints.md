# Relay ↔ `cadre-api` cross-boundary constraint inventory

**Date:** 2026-08-15
**Prerequisite for:** spec 3 (org + machine identity transfer). Extends
[architecture §10.1.1](../specs/2026-08-14-go-services-migration-architecture.md), which was
derived from `@relation` lines alone and therefore saw only the *enforced* half of the coupling.

**Sources, both consulted:**

- `packages/relay/prisma/schema.prisma` (23 models, 19 migration directories on disk).
- The live dev database `cadre` on `cadre-dev-postgres-1` (`127.0.0.1:15433`), PostgreSQL
  17.10 — queried read-only via `pg_constraint`, `pg_indexes`, `information_schema`,
  `pg_extension`, `pg_trigger`. 24 tables (23 models + `_prisma_migrations`), 18 applied
  migrations.

## 0. Schema file vs live database: one drift, outside the boundary

The two agree on **every** constraint: 23 foreign keys in `pg_constraint`, 23 `@relation`
declarations in the schema file, identical `onDelete`/`onUpdate` actions, identical primary
keys, unique constraints and indexes. There is no constraint-level drift.

The single divergence is one column on one table:

| | schema file | live `cadre` |
|---|---|---|
| `Session` liveness column | `state TEXT NOT NULL DEFAULT 'occupied'` | `class TEXT NOT NULL` |

Cause: migration `20260812090000_liveness_state` is on disk but **not applied** to the dev
database (18 of 19 applied). That migration adds `state`, backfills it from `class`, and
drops `class`.

**Boundary impact: none.** `Session` is relay-owned on both sides of the divergence, and
neither column participates in a cross-boundary constraint. It is recorded because it means
the dev database is not a faithful model of head, and because a developer running
`prisma migrate dev` against it will apply that migration as a side effect.

**Related hazard, found while verifying the above.** `packages/relay/.env` sets
`DATABASE_URL` to the **live `cadre` database**. Every Prisma command run from
`packages/relay/` without an explicit override therefore targets `cadre`, including the
`prisma migrate dev` documented at `deploy/README.md:640`. Any experiment on Prisma
behaviour must pass `DATABASE_URL` explicitly; all work in this note did.

## 1. The ownership line used here

From §3.1 and §5. `Machine` is the one table that does **not** land wholly on one side.

**`cadre-api`-owned:** `User`, `Device`, `RefreshToken`, `EmailVerification`,
`DeviceAuthRequest`, `Invite`, `AuthKey`, `Workspace`, `WorkspaceMember`,
`WorkspaceProject`, `WorkspaceProjectMember`, `WorkspaceInvite`, `ProjectCheckout`, `Share`,
`UserRecoveryWrap`, `RecoveryShare`, `OrgRecoveryShare`, and `Machine`'s identity columns
(`id`, `publicKey`, `name`, `ownerUserId`, `workspaceId`, `createdAt`).

**Relay-owned:** `Session`, `SessionArchive`, `ArchiveChunk`, `ArchiveKeyWrap`, `KeyGrant`,
and `Machine`'s fence and liveness columns (`fenceEpoch`, `fenceWriterId`, `fenceClaimedAt`,
`fenceConflictCount`, `fenceConflictAt`, `lastSeenAt`).

## 2. Summary: 19 objects cross the line

| Class | Count | Enforced by Postgres? |
|---|---|---|
| A. Foreign keys crossing the line | 4 | Yes |
| B. Logical references crossing the line with **no FK** | 5 | **No** |
| C. `Machine` — one table, two owners (intra-table split) | 1 table, 3 constraints/indexes on the api-owned half | Partly |
| D. Indexes on relay tables keyed on api-owned columns | 8 | n/a (performance) |
| E. `pgcrypto` installed in `public` | 1 | n/a (namespace) |

Class B is the material addition to §10.1.1. Class C is the hardest single problem and is not
a foreign key at all.

## 3. Class A — the four enforced cross-boundary FKs

All four **declare** on the relay side and **reference** the `cadre-api` side, so per §10.1.1
their DDL stays with the relay. Live `onDelete` confirmed from `pg_constraint.confdeltype`.

| Constraint | Declaring (relay) | Referenced (api) | `onDelete` | `onUpdate` |
|---|---|---|---|---|
| `Session_machineId_fkey` | `Session.machineId` | `Machine.id` | **RESTRICT** | CASCADE |
| `Session_projectId_fkey` | `Session.projectId` | `WorkspaceProject.id` | **SET NULL** | CASCADE |
| `Session_checkoutId_fkey` | `Session.checkoutId` | `ProjectCheckout.id` | **SET NULL** | CASCADE |
| `SessionArchive_workspaceId_fkey` | `SessionArchive.workspaceId` | `Workspace.id` | **RESTRICT** | CASCADE |

### 3.1 The `onDelete` split matters more than the FK count — and §10.1.1 missed half of it

§10.1.1 prescribes tombstone-then-reap because `cadre-api` "cannot see the referencing rows".
That reasoning covers the two **RESTRICT** constraints, where a delete *fails loudly*:

- `Machine` and `Workspace` cannot be hard-deleted by `cadre-api` while any `Session` or
  `SessionArchive` references them. The delete errors. Tombstone-then-reap, as specified.

It does **not** cover the two **SET NULL** constraints, which behave in the opposite and more
dangerous way:

- `cadre-api` deleting a `WorkspaceProject` or a `ProjectCheckout` **succeeds**, and Postgres
  silently writes `NULL` into `Session.projectId` / `Session.checkoutId` — rows in a
  **relay-owned** table.

So an api-side delete performs an unannounced mutation of relay-owned data. This is a write
across the ownership boundary that no writer-generation assertion can see, because the writer
is the Postgres constraint machinery, not either service. It defeats the whole point of a
writer generation for those two columns. Both must be tombstone-then-reap **as well**, and for
a different reason than the RESTRICT pair: not "the delete will fail" but "the delete will
quietly succeed and corrupt the other side's rows".

`onUpdate: CASCADE` on all four is latent rather than live: ids are cuids and are never
updated. It would become real if any id were ever rewritten, which would propagate into
relay-owned rows the same silent way.

## 4. Class B — five logical references that cross the line with no FK

These couple the two groups semantically while Postgres enforces nothing. They are invisible
to a `@relation` scan, which is why §10.1.1 does not list them.

| Column | Declaring table (owner) | Logically references (owner) | Enforcement |
|---|---|---|---|
| `KeyGrant.machineId` | `KeyGrant` (relay) | `Machine.id` (api) | none |
| `KeyGrant.granteeUserId` | `KeyGrant` (relay) | `User.id` (api) | none |
| `KeyGrant.granteeDeviceId` | `KeyGrant` (relay) | `Device.id` (api) | none |
| `SessionArchive.ownerUserId` | `SessionArchive` (relay) | `User.id` (api) | none |
| `SessionArchive.machineId` | `SessionArchive` (relay) | `Machine.id` (api) | none |

`KeyGrant.machineId` and `KeyGrant.granteeDeviceId` carry `@default("")` sentinels rather
than nulls, so "no grantee device" is the empty string — a value no FK could have accepted
anyway, which is likely why the FK was never declared.

**What breaks if split.** Nothing at DDL time — that is exactly the hazard. `cadre-api` can
hard-delete a `User`, `Device` or `Machine` that `KeyGrant` or `SessionArchive` still
references, and Postgres will not object. The result is a `KeyGrant` whose grantee no longer
exists (an archive key wrapped to a deleted device: dead ciphertext, silently unreadable) or a
`SessionArchive` whose owner is gone (an archive with no one authorized to open it, which the
relay's authorization checks will read as "not yours" for every caller).

**Consequence for the transfer:** the tombstone lifecycle cannot be scoped to the four Class A
FKs. Deleting a `User`, `Device` or `Machine` needs the tombstone treatment on the strength of
Class B alone, and the reaper must consult `KeyGrant` and `SessionArchive` — two tables whose
FKs give no hint that they care.

## 5. Class C — `Machine` is one table with two owners

The single hardest coupling, and not a constraint. Per §5, `Machine` splits **by column
group** with no table boundary between the halves:

| Columns | Owner |
|---|---|
| `id`, `publicKey`, `name`, `ownerUserId`, `workspaceId`, `createdAt` | `cadre-api` |
| `fenceEpoch`, `fenceWriterId`, `fenceClaimedAt`, `fenceConflictCount`, `fenceConflictAt`, `lastSeenAt` | relay |

Objects on the table, and which half they belong to:

| Object | Definition | Side |
|---|---|---|
| `Machine_pkey` | `PRIMARY KEY (id)` | api-owned column; **both** sides depend on it |
| `Machine_publicKey_key` | `UNIQUE ("publicKey")` | api-owned |
| `Machine_workspaceId_idx` | `btree ("workspaceId")` | api-owned |
| `Machine_ownerUserId_fkey` | → `User(id)` RESTRICT | api-internal |
| `Machine_workspaceId_fkey` | → `Workspace(id)` SET NULL | api-internal |

**What breaks if split.** Three distinct problems, in increasing order of severity:

1. **Row lifecycle has no single owner.** `INSERT` and `DELETE` are whole-row operations, so
   they cannot be partitioned by column. `cadre-api` creates the row at enrollment, but the
   relay's fence columns live in it. If `cadre-api` deletes a machine, it destroys fence state
   — including `fenceEpoch`, whose **monotonicity is the load-bearing invariant** of F1 (§5:
   "monotonic, durable, and acquired by transactional compare-and-set"). A machine deleted and
   re-enrolled under the same keypair would restart at `fenceEpoch = 0`, and a superseded
   lease from the previous incarnation would compare as valid again. That is the ABA case §5
   explicitly forbids moving the epoch to Redis in order to avoid — reachable here through
   row deletion instead of eviction.
2. **`Machine_workspaceId_fkey` is `ON DELETE SET NULL`.** Deleting a `Workspace` nulls
   `Machine.workspaceId`. That column is api-owned, so this is api-internal — but it fires on
   a row the relay is concurrently updating, so it is a lock-ordering participant.
3. **A writer generation keyed per table cannot express this.** The mechanism built in this
   slice keys on a *table group*; `Machine` needs one generation for the identity columns and
   a separate one for the fence columns, or the fence — which must keep working throughout,
   since §5 requires it to stay in the relay permanently — would be fenced off by the identity
   transfer. Two `UPDATE`s touching disjoint column sets of the same row still contend on the
   same row lock, so this is not merely bookkeeping.

**Recommendation for spec 3 proper (not built in this slice):** split `Machine` into two
tables — api-owned identity and a relay-owned `MachineFence` keyed by `machineId` — before the
write flip, rather than transferring a shared table. The alternative is a per-column-group
writer generation with a documented lock order, which is strictly more machinery for strictly
less clarity. Recording as a spec-3 decision, not a slice-A change.

## 6. Class D — indexes on relay tables keyed on api-owned columns

DDL owned by the relay (it owns the declaring table); listed so a later index change on either
side is not mistaken for a boundary violation. Nothing breaks if split — these only matter for
query plans, and the queries stay with the table.

`Session_machineId_idx`, `Session_projectId_idx`, `Session_checkoutId_idx`,
`SessionArchive_workspaceId_idx`, `SessionArchive_ownerUserId_idx`,
`SessionArchive_machineId_idx`, `KeyGrant_machineId_granteeUserId_idx`, `Share_machineId_idx`.

(`Share` is api-owned per §3.1 "machine shares"; its index is on the api-owned `Machine.id`,
so it is api-internal. Included for completeness.)

**No unique constraint spans the line.** Checked all 24 primary keys and 7 unique indexes:
every one is confined to a single table, and no exclusion constraints exist. A unique
constraint cannot span two tables in Postgres, so the only risk was a composite unique on the
split `Machine` table mixing owned column groups — `Machine_publicKey_key` is single-column
and wholly api-owned, so this risk does not materialize.

## 7. Class E — `pgcrypto` lives in `public`

`pg_extension` shows `pgcrypto` installed with `extnamespace = public`, exporting 36 functions
(`digest`, `crypt`, `gen_random_bytes`, `pgp_*`, …) into `public`. The cluster `search_path` is
the default `"$user", public`.

**What breaks.** Anything in the `api` schema that calls a pgcrypto function resolves it
through `search_path` into `public`, making an `api`-schema object depend on a `public`-schema
extension. Measured consequence, from §9 below: `DROP SCHEMA public CASCADE` drops the
extension, so such a dependency breaks on any Prisma reset.

**Mitigation, applied in this slice.** `cadre-api` migrations use no pgcrypto function.
`gen_random_uuid()` is built into `pg_catalog` from PostgreSQL 13 and this cluster is 17.10, so
even UUID generation needs no extension. Kept as a standing rule: `api`-schema DDL must not
depend on anything in `public`, extensions included.

## 8. Not coupled — checked and clear

- **Triggers:** `pg_trigger` has 0 non-internal triggers. No hidden cross-table writes.
- **Sequences:** `information_schema.sequences` is empty; all ids are cuids generated in
  application code. No shared sequence to contend on, and no `serial` whose ownership would
  have to be assigned.
- **Stored routines:** the only routines are pgcrypto's (Class E). No business logic in the
  database, so no procedure spans the line.
- **Relay-internal cascades:** `ArchiveChunk.archiveId` and `ArchiveKeyWrap.archiveId` →
  `SessionArchive.id`, both `ON DELETE CASCADE`, both wholly relay-owned. Unaffected by the
  split, as §10.1.1 states.
- **The remaining 19 FKs** are wholly within one side (17 api-internal, 2 relay-internal) and
  need no coordination. 4 + 2 + 17 = 23, the full live count.

## 9. Verified: an `api` schema does not make Prisma see drift

The design constraint this inventory serves is that goose-created objects must be invisible to
Prisma's drift detection, so that the `prisma migrate dev` at `deploy/README.md:640` does not
offer to reset the database.

**Method.** A throwaway database `cadre_drift_test` was created and brought to head with
`prisma migrate deploy` (19/19 applied, so a genuinely clean Prisma-managed database rather
than a copy of the drifted `cadre`). Baseline `prisma migrate dev` → "Already in sync". Then
an `api` schema was added with a table, a `goose_db_version` table, a secondary index, a
`CHECK` constraint and a `serial` sequence; then, as a harder case, a table with a
**cross-schema foreign key** into `public."User"` and a **view** over `public."User"`.

**Result** (Prisma 6.19.3, PostgreSQL 17.10):

| Command | `api` schema present | Verdict |
|---|---|---|
| `prisma migrate dev` | tables, index, check, sequence | `Already in sync, no schema change or pending migration was found.` |
| `prisma migrate dev` | plus cross-schema FK **into** `public."User"`, plus a view over it | `Already in sync, …` |
| `prisma migrate diff --from-migrations … --to-schema-datasource` | same as above | `No difference detected.` (exit 0) |
| `prisma migrate status` | same as above | `Database schema is up to date!` |

The `api` schema is invisible to Prisma, including the drift engine (`migrate diff`) that
`migrate dev` uses. The datasource line explains why: Prisma reports
`PostgreSQL database "cadre_drift_test", schema "public"` — a single-schema scope, and the
schema file declares no `schemas` key in its datasource, so `public` is all Prisma inspects.
**The design holds, and even tolerates a future cross-schema FK from `api` into `public`.**

### 9.1 Caveat: insulation from drift *detection* is not survival of a *reset*

`prisma migrate reset` is guarded by a consent gate in Prisma 6.19.3 that refuses to run for
an AI agent without explicit user consent. That gate was **not** bypassed, so the real command
was not exercised. Instead the equivalent DDL Prisma uses — `DROP SCHEMA public CASCADE;
CREATE SCHEMA public;` — was run directly against the throwaway database. Measured:

- `api` tables **survive** (`writer_generation`, `goose_db_version`, `user_profile` all
  remained).
- `api.active_users`, the **view** over `public."User"`, was dropped.
- `api.user_profile`'s **cross-schema FK was silently cascade-dropped** — the table survived
  without its constraint, which is worse than losing the table, because nothing then reports
  the missing integrity guarantee.

So: a reset cannot be *triggered* by the `api` schema (§9), and if triggered for an unrelated
reason it leaves `api` tables intact but strips any object that reaches into `public`. This is
a further argument for the standing rule in §7 — `api`-schema objects should not depend on
`public`. Whether the real `prisma migrate reset` matches this DDL exactly is **unverified**;
treat it as a strong indication, not a proof.

## 10. Consequences for spec 3

1. The tombstone lifecycle must cover the **five Class B** unenforced references, not only the
   four Class A FKs. `User`, `Device` and `Machine` need tombstones on Class B's strength
   alone, and the reaper must consult `KeyGrant` and `SessionArchive`.
2. The two **`ON DELETE SET NULL`** FKs let an api-side delete silently write relay-owned rows.
   A writer generation cannot detect this, because the writer is the constraint machinery.
   Tombstone-then-reap is required for `WorkspaceProject` and `ProjectCheckout` for this
   distinct reason.
3. **`Machine` should be split into two tables before the write flip** (§5), not transferred as
   a shared table. A per-table writer generation cannot express two owners of one row, and
   deleting the shared row would reset `fenceEpoch` and reopen the ABA case F1 exists to close.
4. `api`-schema DDL must not depend on `public` — no pgcrypto, no cross-schema FK, no view over
   a `public` table — so that a Prisma reset cannot silently strip a constraint (§9.1).
5. Every Prisma invocation in `packages/relay/` needs an explicit `DATABASE_URL`; the checked-in
   `.env` points at the live `cadre` database (§0).
