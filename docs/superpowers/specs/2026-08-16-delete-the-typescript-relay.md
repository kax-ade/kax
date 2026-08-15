# Completing the Go Migration: Deleting the TypeScript Relay

**Date:** 2026-08-16
**Status:** Architecture decision. Direction given by the user on 2026-08-16: *"migrate everything to go and delete the ts relay. should also have access control in go."* Supersedes the cutover machinery of `2026-08-14-go-services-migration-architecture.md` §10.1 and its subsections.
**Question:** The 2026-08-14 architecture assumed a live TypeScript relay whose data had to survive the move. That premise is false — there is no production database. What does the migration look like when nothing needs preserving?
**Components touched:** `relay` (deleted), `api`, `transport`, `desktop`, `cli`, `cadred`, `security`.

**Evidence / opinion separation.** §1 and §2 are **measured on this machine on 2026-08-16**, reproducible from the commands recorded inline. §3–§8 are **design**: they follow from the measurements but are choices. §9 is **opinion**.

---

## 1. The premise that changed

`2026-08-14-go-services-migration-architecture.md` §10.1 designed a phased handoff: `cadre-api` deploys read-only, equivalence is verified against the live database, then a writer generation is bumped to transfer ownership of a table group without ever having two writers. That design is correct for its premise. Its premise was that the `cadre` database held data whose loss would be unacceptable.

It does not. Every row in it was created by development and by AI-written tests; it has been dropped and re-seeded once already in this project's history, deliberately, and the account it holds was recreated in minutes. The user's instruction on 2026-08-16 states it directly: *"we do not need to consider db migration, because there is no production db in the TS version."*

This inverts the cost of the safest option. When data must survive, a phased dual-writer handoff is the cheap way to avoid catastrophe. When it need not, the same machinery is pure carrying cost — and it is not small:

| Artifact | LOC | Purpose |
|---|---:|---|
| `packages/relay/src/writer-generation.ts` | 427 | TS side of the fence |
| `packages/api/internal/writergen/` | 516 | Go side of the fence |
| `packages/api/internal/dbtest/realschema.go` | 398 | Rebuild Go's test DB from Prisma migrations |
| `packages/api/internal/dbtest/equivalence_test.go` | 504 | Prove Go's fixtures match Prisma's schema |
| `packages/relay/scripts/guarded-prisma.mjs` | ~90 | Stop Prisma destroying a non-disposable DB |
| `deploy/sql/cadre-api-{reader,writer}-role.sql` | ~230 | Column-level grants for a two-writer window |
| `deploy/README.md` cutover runbook | ~180 | Operator procedure for the bump |
| **Total** | **~2,345** | |

All of it exists to make a transition safe that no longer needs to be safe. It is deleted by this spec, not ported.

**One thing it is not safe to delete early.** The fence has a second function: it prevents two writers while the TypeScript relay still writes `Session`, `SessionArchive` and `ArchiveChunk`. That function is real until the relay stops running. So the fence is the *second-to-last* thing removed, after the last TS writer and before the schema collapse (§7).

## 2. Measured gap

### 2.1 Route surface

Measured 2026-08-16 by extracting route registrations from both trees and normalising path parameters:

```
grep -rhoE '\.(get|post|put|patch|delete)\(\s*"[^"]+"' --include=*.ts packages/relay/src   → 75 routes
grep -rhoE '"(GET|POST|PUT|PATCH|DELETE) /[^"]*"' --include=*.go packages/api/internal      → 37 routes
```

The diff is **41 routes**, of which `GET /health` is a false positive — Go serves it at `internal/relay/health.go:400` and `internal/server/server.go:97`, with a report body (`status`, `checks.postgres`, `checks.redis`, `checks.outbox`, `checks.visibility`) that is a strict superset of the TypeScript one at `relay/src/health.ts:91-108`.

**40 routes to port.** They are one coherent domain: workspaces, projects, checkouts, membership, invites, auth keys, machine enrollment, device authorization, key grants, shares, plus `GET /users`, `GET /org` and `GET /ice-servers`.

### 2.2 Data access is largely already there

Counting Prisma table names referenced from non-test Go:

| Referenced from Go | Not referenced from Go |
|---|---|
| `User` (90), `Device` (34), `RefreshToken` (25), `MachineFence` (23), `RecoveryShare` (20), `Workspace` (19), `SessionArchive` (19), `DeviceAuthRequest` (17), `Session` (16), `ArchiveChunk` (14), `EmailVerification` (13), `WorkspaceMember` (12), `OrgRecoveryShare` (12), `Machine` (12), `UserRecoveryWrap` (10), `KeyGrant` (10), `Share` (7), `ArchiveKeyWrap` (6), `WorkspaceProject` (5), `WorkspaceProjectMember` (3) | `Invite`, `AuthKey`, `WorkspaceInvite`, `ProjectCheckout`, `AuthorizationFloor`, `LifecycleOutboxCursor` |

**20 of 26 tables already have a Go reader.** The gap is missing CRUD handlers, not missing data access.

### 2.3 Access control is already ported

`packages/api/internal/relay/role.go` (152 lines) implements the four-layer most-specific-wins lattice in full: `EffectiveRole` at `:69`, the share→role collapse at `:131`, and `CanRead`/`CanWrite`/`CanManage` at `:142`/`:148`/`:152`. The TypeScript original (`effective-role.ts`, 86 lines) has no capability the Go version lacks.

The user's instruction *"should also have access control in go"* is therefore satisfied at the level of the decision function. What is missing is its application: the 40 routes each carry an authorization rule, and several of those rules live in the handler rather than in `effectiveRole` — `canManageProject` (`app.ts:262-270`), the owner-only check on `POST /machines/:id/shares`, the self-machine bypasses, and the grantee-or-manager rule on `POST /machines/:id/key-grants`. §4 treats those as first-class.

### 2.4 Three tables should be deleted rather than ported

- **`AuthorizationFloor` and `LifecycleOutboxCursor`** are TypeScript-only *by design*. `internal/relay/revocation.go:22-55` documents the divergence: Go does not accumulate a floor from the outbox stream and does not write a floor table, reading `authorization_epoch` in its own schema directly via `internal/auth/floor.go:23`. Porting them would resurrect a design Go already replaced.
- **`Invite`** backs `POST /invites`, which is a permanent `410 Gone` tombstone (`app.ts:1478`, 17 lines, zero store calls). The route survives as a 410 in Go; the table does not survive at all.

**26 tables → 23.**

### 2.5 The archive GC sweep is unported, and it is the largest behavioural gap

`packages/relay/src/server.ts:279-295` runs two sweepers on an interval: `sweepUnconfirmedChunks` and `sweepExpiredArchives` (`archive/gc.ts:9`, `:32`). Go reads `archiveRetentionDays` (`internal/relay/archive_pgstore.go:64`) but implements neither sweep, and has no `DeleteSessionArchive`, no `DeleteArchiveChunk`, and no unconfirmed-chunk query.

Left unported, retention silently stops being enforced and orphaned S3 objects are never reclaimed. This is not a route, so no route-parity check would catch it.

### 2.6 Three clients still speak socket.io

```
packages/client/src/relay/registry.ts:1
packages/daemon/src/forwarder.ts:1
packages/transport/src/relay-client.ts:1
```

The Go relay is raw-WebSocket-only at `/relay/v1` (`internal/relay/envelope.go:15`); it contains no engine.io implementation, only comments explaining framing parity. `docs/relay-ws-protocol.md` states the required order outright: socket.io *"is retired only after"* clients move.

Deleting the TypeScript relay therefore **requires** the client migration first, or the desktop app and CLI lose their connection. This was already designed as spec 5 in the 2026-08-14 architecture (§8.3, "an explicit versioned client protocol migration"); this spec schedules it as a hard prerequisite rather than a follow-on.

## 3. What replaces the relay

`cadre-relay` (Go, `packages/api/cmd/cadre-relay`, `internal/relay`, 11,561 LOC non-test) already serves the connection plane: rooms, frames, signalling, uplinks, presence, fences, visibility, archives. It gains the 40 routes and the GC sweep. `cadre-api` (`cmd/cadre-api`, `internal/server`) keeps identity, accounts, tokens, devices and recovery.

The route split follows the ownership boundary already decided in the 2026-08-14 architecture §3.1: **org and product routes go to `cadre-api`**, not to the relay. Concretely, of the 40:

| Destination | Count | Routes |
|---|---:|---|
| `cadre-api` | 29 | workspaces (6: POST, GET, GET/:id, PATCH/:id, DELETE/:id, plus `GET /org`), workspace members (4), workspace projects (2), projects (2: `GET /projects/:id`, `DELETE /projects/:id`), project members (4), checkouts (2), invites (3: `POST /workspaces/:id/invites`, `POST /invites/workspace/consume`, `POST /invites` → 410), auth keys (3), `POST /enroll/machine`, device authorization (2), `GET /users` |
| `cadre-relay` | 11 | `GET /machines`, `GET /machines/:id/{sessions,keys,owner,fence,shares}`, `POST /machines/:id/{shares,key-grants}`, `GET /ice-servers`, `PUT /workspaces/:id/archive-settings` |

The boundary test is whether a route reads connection state. `GET /machines/:id/sessions` reads the live session registry and `PUT /workspaces/:id/archive-settings` gates on storage configuration the relay holds; `POST /workspaces` touches neither.

## 4. Authorization is ported as a table, not as prose

Each of the 40 routes carries an authorization rule that today lives partly in `effectiveRole` and partly in the handler. Porting handlers one at a time invites the rules to drift, and an authorization rule that drifts is a privilege hole rather than a bug.

The rules are therefore extracted into a single Go table — route → required capability → scope → special cases — and each route's handler consults it rather than restating it. The cases that are not plain `effectiveRole` calls and must be represented explicitly:

1. **`canManageProject`** (`app.ts:262-270`): workspace owner/admin **or** project-member owner/admin. Used by 5 routes.
2. **Self-machine bypass**: a machine principal may read its own `sessions`, `owner`, `fence`, `shares` regardless of role. Used by 5 routes.
3. **Owner-only**: `POST /machines/:id/shares` requires `machine.ownerUserId === principal.id` — workspace admin is *not* sufficient.
4. **Sharee-or-owner**: `GET /machines/:id/keys` admits the owner or an explicit sharee, and specifically *not* workspace members.
5. **Grantee-or-manager**: `POST /machines/:id/key-grants` requires `canWrite` on the workspace **and** (`principal.id === grant.granteeUserId` or role in owner/admin).
6. **Owner-target refusal**: member mutation routes return 409 when the target is the workspace owner, and reject `role === "owner"` in the request body.
7. **Redeemable-role clamp**: invite consumption and machine enrollment may grant only `isRedeemableRole` roles — never `owner` — and enrollment never overwrites an existing membership.
8. **Uniform 401**: `GET /machines/:id/{sessions,owner,fence}` return 401 rather than 403/404 to avoid disclosing machine existence.

Each of the eight gets a test that fails when the rule is removed. A mutation check — delete the rule, watch the test go red — is the acceptance criterion, because this project has already found three tests that passed without exercising the behaviour they named.

## 5. Ordering

The fence's remaining function (§1) and the client transport dependency (§2.6) fix the order:

1. **Port the 40 routes** to Go, relay and api as split in §3. The TypeScript relay keeps serving them; Go serves them in parallel and is tested against the same vectors.
2. **Port the archive GC sweep** (§2.5).
3. **Migrate the three clients** from socket.io to `/relay/v1` (§2.6).
4. **Cut traffic to Go** and stop the TypeScript relay. This is the moment the last TS writer dies.
5. **Delete the fence** on both sides, and the cutover machinery listed in §1.
6. **Collapse the schema** (§7).
7. **Delete `packages/relay`**, `@node-rs/argon2`, `password.ts`, and the Prisma toolchain.
8. **Re-seed the development database** from the Go baseline.

Steps 1–3 are independent of each other and may proceed in parallel. Steps 4–8 are strictly sequential.

## 6. What `@node-rs/argon2` was, and why it goes

`@node-rs/argon2` is not a JavaScript implementation. It is `napi-rs` bindings over the RustCrypto `argon2` crate — `"description": "RustCrypto: Argon2 binding for Node.js"`, version 1.8.3, with fourteen prebuilt platform binaries. There was never a pure-JS argon2 in this tree, so "use a native Rust library instead" describes what is already installed.

It has one consumer: `packages/relay/src/password.ts`, ten lines, imported only by `app.ts`. `cadre-api` owns password hashing after the cutover via `golang.org/x/crypto/argon2` (`internal/password`, 374 LOC). The dependency therefore dies with the relay and needs no replacement.

Two things not to confuse with it:

- `packages/crypto` uses **`hash-wasm`'s** argon2id for the recovery-share KDF, not `@node-rs/argon2`. That one runs in the Tauri webview, which is why it is wasm. It stays, and `golden-vectors.test.ts` already fences cross-implementation agreement.
- `password-contract.test.ts` exists to prove Go can verify a PHC string `@node-rs/argon2` wrote. With no data to inherit, it stops being load-bearing. It is kept anyway: PHC is a standard format, the test is cheap, and it documents an interoperability property a future Rust daemon may want.

## 7. Schema collapse

Today Prisma owns 26 tables in `public` and goose owns 5 in a configurable `api` schema (`writer_generation`, `authorization_epoch`, `lifecycle_event`, `resource_tombstone`, `tombstone_confirmation`). The two-schema split is not a design preference — `migrations/00001_writer_generation.sql` states its reason: *"an unqualified CREATE lands there and cannot land in `public` — the schema Prisma diffs."*

With Prisma gone the reason is gone. The end state is **one schema, one migration tool, 23 + 4 tables** (`writer_generation` leaves with the fence).

The collapse is verified rather than trusted. A reference dump was taken on 2026-08-16 by applying all 23 Prisma migrations to a throwaway `cadre_baseline_test` and dumping the result:

```
docker exec cadre-dev-postgres-1 pg_dump -U cadre -d cadre_baseline_test \
  --schema-only --no-owner --no-privileges --no-comments -T '_prisma_migrations'
→ 1,068 lines: 26 tables, 34 indexes, 24 foreign keys, 0 enums
```

The hand-written goose baseline must diff clean against this reference modulo the three intentional deletions of §2.4 and the intentional renames. A test performs that diff so the collapse cannot silently drop a column — the failure mode `realschema.go:9-14` was written to catch, preserved after the file that catches it is deleted.

## 8. Consequences worth taking

Two improvements become available only after the routes move, and should be taken in the same work rather than deferred:

**Visibility polling becomes event-driven.** `internal/relay/visibility.go:26-38` explains that Go polls because the `org` EventEmitter *"is an EventEmitter inside one Node process… this binary serves none of the routes that raise it."* Once Go serves those routes it can emit directly, `VisibilityWatcher`'s ticker becomes a fallback rather than the mechanism, and `checks.visibility: "stale"` stops being a health signal that can fire in normal operation.

**The N+1 queries do not have to be ported.** `GET /workspaces/:id/members` and `GET /projects/:id/members` call `findUserById` per member; `GET /machines` calls `effectiveRole` per machine. The 2026-08-14 architecture §2.4 identified these as costs "the migration must not inherit". They are rewritten as set-based queries, and each gets a test asserting the query count so the N+1 cannot return.

## 9. Opinion

The 2026-08-14 architecture was written to protect data. It did that job carefully, and the rehearsal on 2026-08-15 proved the procedure worked end to end against a clone of the real database. Deleting ~2,345 lines of it two days later is not an admission that the work was wrong; it is what happens when a premise is corrected. The right response to "there is no production database" is to notice how much of the design was load-bearing only for that premise, and remove exactly that much.

What survives the correction is the part that was never about data: `EffectiveRole`, the epoch-based revocation floor, the commit-visibility watermark on the outbox, the raw-WebSocket protocol, the conformance vectors. Those exist because the system needs them, not because the migration did.

The risk this spec carries is §2.6. Deleting the relay is a client-visible change, and the three socket.io call sites are the only thing standing between "Go serves everything" and "the desktop app cannot connect". Sequencing them before step 4 is the whole safety argument, and it is the step most likely to be tempting to skip.
