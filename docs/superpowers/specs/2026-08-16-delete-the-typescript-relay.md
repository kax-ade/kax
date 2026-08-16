# Completing the Go Migration: Deleting the TypeScript Relay

**Date:** 2026-08-16
**Status:** Architecture decision. Direction given by the user on 2026-08-16: *"migrate everything to go and delete the ts relay. should also have access control in go."* Supersedes the cutover machinery of `2026-08-14-go-services-migration-architecture.md` §10.1 and its subsections. Revised once after an independent review pass; §11 records the triage.
**Question:** The 2026-08-14 architecture assumed a live TypeScript relay whose data had to survive the move. That premise is false — there is no production database. What does the migration look like when nothing needs preserving?
**Components touched:** `relay` (deleted), `api`, `transport`, `desktop`, `cli`, `cadred`, `security`.

**Deployment context, stated once because several decisions depend on it.** CADRE has one deployment: the developer's own machine, a `docker-compose.dev.yml` stack with a single relay container, one Postgres, one Redis, one MinIO. There is no fleet, no load balancer, no third-party client population. Where a production migration would need a compatibility window, this one needs a rebuild.

**Evidence / opinion separation.** §2 is **measured on this machine on 2026-08-16**, reproducible from the commands recorded inline; where a conclusion is inferred rather than measured, it says so. §3–§9 are **design**. §10 is **opinion**.

---

## 1. The premise that changed

`2026-08-14-go-services-migration-architecture.md` §10.1 designed a phased handoff: `cadre-api` deploys read-only, equivalence is verified against the live database, then a writer generation is bumped to transfer ownership of a table group without ever having two writers. That design is correct for its premise. Its premise was that the `cadre` database held data whose loss would be unacceptable.

The user's instruction on 2026-08-16 states otherwise: *"we do not need to consider db migration, because there is no production db in the TS version."* This is an **authorization to treat the data as disposable**, not a measurement — the spec does not claim to have proven no other database exists anywhere, only that the owner of this one has said it may be dropped. That authorization is sufficient, and it inverts the cost of the safest option: when data must survive, a phased dual-writer handoff is the cheap way to avoid catastrophe; when it need not, the same machinery is carrying cost.

The machinery divides into two piles, and conflating them overstates the saving:

**Deleted outright — no successor:**

| Artifact | LOC |
|---|---:|
| `packages/relay/src/writer-generation.ts` | 427 |
| `packages/api/internal/writergen/` | 516 |
| `packages/relay/scripts/guarded-prisma.mjs` | ~90 |
| `deploy/sql/cadre-api-{reader,writer}-role.sql` | ~230 |
| `deploy/README.md` cutover runbook | ~180 |
| **Subtotal** | **~1,443** |

**Replaced, not deleted — the function survives in a smaller form (§8):**

| Artifact | LOC | What survives |
|---|---:|---|
| `packages/api/internal/dbtest/realschema.go` | 398 | Schema-drift detection, against a committed reference dump instead of a live Prisma run |
| `packages/api/internal/dbtest/equivalence_test.go` | 504 | The column-by-column diff itself |
| **Subtotal** | **902** | |

So the honest figure is **~1,443 lines deleted and ~902 lines rewritten smaller**, not 2,345 lines of pure saving.

**Measured outcome (2026-08-16), replacing the estimate above for the second pile.** Both files were deleted outright rather than rewritten: `baseline_test.go` had already absorbed their function, and better — `equivalence_test.go` permitted a fixture to be *narrower* than reality, a whole class of missing column it could not fail on, while the baseline check fails on any difference outside a three-table allow-list and additionally covers types, sequences, extensions and the `Down` path. Retiring the transcribed fixtures alongside them came to **1,553 lines deleted against 345 added, net −1,208**, and touched no calling test: the four `Create*Tables` helpers now bring the database to migration head, so every DB-backed suite runs against the real schema instead of a transcription of it. Two mutations confirm that is real rather than nominal — dropping a `NOT NULL` in the baseline fails the drift check, and demoting a `UNIQUE` index fails `internal/accounts` with `42P10`.

One capability was genuinely lost and is fenced separately: those files ran `prisma migrate deploy` live, so they would have noticed a **new** Prisma migration landing. The frozen reference cannot. `dbtest/reference_freshness_test.go` counts the migration directories and pins the newest name, needs neither Prisma nor a database, and is written to skip once `packages/relay` is gone.

**One thing it is not safe to delete early, and the reason is stronger than it first looked.** The fence has a second function: it prevents two writers while the TypeScript relay still writes `Session`, `SessionArchive` and `ArchiveChunk`. That function is real until the relay *process* is gone — not until traffic is cut.

It also turns out to be the only mechanism available for proving the process **is** gone. The relay implements no graceful shutdown — no signal handler in `packages/relay/src`, and `sh` as PID 1 in its container, so `docker stop` cannot demonstrate that node finished a write (§2.7, §5 step 8). Bumping the generation away from `cadre-relay` before stopping it makes any surviving write fail its assertion instead of landing. So the machinery this section deletes as unnecessary insurance is, at the last moment before its removal, the thing that makes its own removal safe. §5 orders it accordingly.

## 2. Measured gap

### 2.1 Route surface

Measured 2026-08-16. The recorded pipeline is the full one, including the deduplication and parameter normalisation the conclusion depends on:

```sh
grep -rhoE '\.(get|post|put|patch|delete)\(\s*"[^"]+"' --include=*.ts packages/relay/src \
  | sed -E 's/\.(get|post|put|patch|delete)\(\s*"/\U\1\E /;s/"$//' | sort -u          # 75
grep -rhoE '"(GET|POST|PUT|PATCH|DELETE) /[^"]*"' --include=*.go packages/api/internal \
  | tr -d '"' | sort -u                                                                # 37
# then :param → {p} on both sides before comm -23
```

**This pipeline is a lower bound on the gap, not a proof of it.** It matches only string-literal registrations: a route mounted through a helper, built from a constant, or registered by a plugin would be missed on either side. The count is corroborated independently — a search pass located every one of the 41 differing routes at a specific `file:line` with its store calls and guard, and that per-route inventory (not the grep count) is what §3 and §4 are built from.

Of the 41, `GET /health` is a false positive: Go serves it at `internal/relay/health.go:400` and `internal/server/server.go:97`, with a body (`status`, `checks.postgres`, `checks.redis`, `checks.outbox`, `checks.visibility`) that is a strict superset of `relay/src/health.ts:91-108`.

**40 routes to port.**

### 2.2 Data access is largely already there

Counting Prisma table names in non-test Go gives 20 of 26 tables referenced, with `Invite`, `AuthKey`, `WorkspaceInvite`, `ProjectCheckout`, `AuthorizationFloor` and `LifecycleOutboxCursor` absent. **A table name appearing in Go does not prove a usable reader**, so the grep is not the evidence. The evidence is a method-level mapping of all 60 `RelayStore` methods (`relay/src/store.ts:279-512`) to named Go functions, which found:

- **56 methods with a named Go equivalent**, e.g. `findMachine` → `relay.PostgresStore.FindMachine` (`relay/pgstore.go:71`), `upsertKeyGrant` → `relay.PostgresRegistryStore.UpsertKeyGrant` (`relay/registry_pgstore.go:412`).
- **Two partial**, and both partials matter: `listWorkspacesForUser` → `relay/pgstore.go:197` returns workspace **ids only**, no row or role, and `findWorkspaceProject` → `relay/pgstore.go:155` returns **only `workspaceId`**, no name or timestamps. Both need widening before the routes that call them can be ported.
- **`updateWorkspaceArchiveSettings` read-only in Go** — `FindWorkspaceArchiveSettings` exists (`relay/archive_pgstore.go:60`), the write does not.
- **~50 methods with no Go equivalent at all**, concentrated in exactly the six unreferenced tables plus the workspace/project/checkout/member CRUD.

So the accurate claim is: **the read paths for the connection plane exist; the org model's writes do not.**

### 2.3 Access control is ported as a decision function, not as policy

`packages/api/internal/relay/role.go` (152 lines) implements the four-layer most-specific-wins lattice: `EffectiveRole` at `:69`, the share→role collapse at `:131`, `CanRead`/`CanWrite`/`CanManage` at `:142`/`:148`/`:152`. Compared function-for-function against `effective-role.ts` (86 lines), nothing is missing.

**Function-name parity is not behavioural parity**, and this spec does not claim the Go lattice has been differentially tested against the TypeScript one. §4 requires that test.

One fact verified rather than assumed, because it changes what porting the routes must do: **Go's tokens carry no role claims.** `internal/tokens/issue.go:166-173` defines `Claims` as `iss, sub, aud, kind, iat, exp, aze` — the 2026-08-14 architecture's §4.2 proposal to embed resolved authorization was never implemented. Roles are therefore a live database read on every request, and a membership change takes effect on the next request without any token invalidation. `BumpEpoch` (`internal/lifecycle/store.go:197`) has no callers outside `tombstone.go:106`, and membership mutation does not need one.

### 2.4 Three tables should be deleted rather than ported

- **`AuthorizationFloor` and `LifecycleOutboxCursor`** are TypeScript-only *by design*. TypeScript is the outbox's **consumer**, writing both tables (`lifecycle-outbox.ts:1001`, `:1054`); the **producer** is Go (`lifecycle.Store.BumpEpoch`, `Tombstone`). `internal/relay/revocation.go:22-55` documents Go deliberately not accumulating a floor from the stream, reading `authorization_epoch` in its own schema via `internal/auth/floor.go:23` instead. Porting these would resurrect a design Go already replaced.
- **`Invite`** backs `POST /invites`, a permanent `410 Gone` tombstone (`app.ts:1478`, 17 lines, zero store calls). The route survives as a 410; the table does not.

**26 tables → 23.**

### 2.5 The archive GC sweep is unported

`packages/relay/src/server.ts:279-295` runs two sweepers on an interval: `sweepUnconfirmedChunks` and `sweepExpiredArchives` (`archive/gc.ts:9`, `:32`). Go reads `archiveRetentionDays` (`internal/relay/archive_pgstore.go:64`) but implements neither, and has no `DeleteSessionArchive`, `DeleteArchiveChunk`, or unconfirmed-chunk query.

Unported, retention silently stops being enforced and orphaned S3 objects are never reclaimed. It is called out here not because it is provably the largest gap — no such ranking was measured — but because it is **destructive-write behaviour that no route-parity check can detect**, which makes it the class of omission most likely to survive to production.

### 2.6 Three clients still speak socket.io

```
packages/client/src/relay/registry.ts:1
packages/daemon/src/forwarder.ts:1
packages/transport/src/relay-client.ts:1
```

The Go relay is raw-WebSocket-only at `/relay/v1` (`internal/relay/envelope.go:15`); it has no engine.io implementation. `docs/relay-ws-protocol.md` states the required order: socket.io *"is retired only after"* clients move.

Because the only clients are built from this repository (see deployment context), there is no version-skew window to manage — but there **is** a rebuild-and-reinstall step, and the desktop app and CLI are non-functional between the relay stopping and that rebuild landing. §5 treats it as a prerequisite, not a follow-on.

**Endpoint and framing parity is not sufficient acceptance.** The migration must also demonstrate parity for: handshake authentication and rejection codes, acknowledgement correlation, reconnect and resume semantics, message ordering under concurrent rooms, heartbeat and idle timeout, the 1 MiB payload ceiling, backpressure on a slow consumer, and token expiry mid-connection. None of these are HTTP-route behaviours and none appear in a route diff.

### 2.7 Cross-cutting HTTP behaviour has no inventory

A route-registration diff does not capture: authentication middleware and its user-vs-machine principal restrictions, rate limiting (`GET /health` is registered `rateLimit:false`), CORS, body size limits, request parsing and coercion, error translation to status codes, or middleware ordering. Two services can serve all 40 routes and still differ in every one of these.

That inventory now exists: `docs/superpowers/notes/2026-08-16-http-crosscutting-inventory.md`. Its findings, verified independently before being recorded here:

**Machine tokens.** `auth.RequireUser` refuses them, and **7 of the 40 routes accept them today**. The daemon holds a machine token. Two of the three resulting failures are silent by design in the client: `GET /machines/:id/shares` → `forwarder.ts:409` returns `null` under a comment reading *"older relay: sharing simply stays off"*, so every share and key grant stops publishing with no error anywhere; `GET /ice-servers` → `forwarder.ts:571` returns `[]`, so WebRTC quietly degrades to host candidates. Only `GET /machines/:id/owner` fails loudly.

**Rate limiting is missing in Go entirely.** The relay runs `@fastify/rate-limit` at 100/min per IP on an `onRequest` hook — *before* authentication — and Go has no equivalent, in the services or in Caddy (grep-verified: no `rate.Limiter`, no `golang.org/x/time/rate`). That leaves `POST /auth/login` unbounded against argon2, and removes the only brute-force defence on `POST /auth/device/approve`'s 40-bit `userCode` and on `POST /enroll/machine`.

**Body limits change size and status.** 413 becomes 400, and the archive body ceiling drops 16× (1 MiB → 64 KiB). That combination is not cosmetic: `archiver.ts:333` treats any status below 500 as non-retryable, and five such failures mark an archive **failed**. Note also that the relay's 1 MiB *frame* ceiling is not its HTTP body limit — socket.io attaches to the raw `http.Server` (`server.ts:229`), so socket bytes never reach Fastify's parser, and the HTTP limit is Fastify's unconfigured default that merely happens to be the same number. Nothing in the repository asserts it.

**Observability and its redaction fence disappear together.** Per-request logging and `x-request-id` have no Go successor, and with them go 75 pino redact paths and a query-parameter allowlist that exists because the relay *emails* `GET /auth/verify?token=…`.

**Smaller, still client-visible:** Fastify answers 404 for a wrong method where Go answers 405 with `Allow`, and the desktop's advice map has no 405 entry; Go does not enforce `Content-Type`, so 415 is lost; the static assets at `/`, `/login` and `/device` have no Go successor; and one `/health` becomes two with different bodies.

## 3. What replaces the relay

`cadre-relay` (Go, `cmd/cadre-relay`, `internal/relay`, 11,561 LOC non-test) already serves the connection plane: rooms, frames, signalling, uplinks, presence, fences, visibility, archives. `cadre-api` (`cmd/cadre-api`, `internal/server`) keeps identity, accounts, tokens, devices, recovery.

The 40 routes split by the ownership boundary of the 2026-08-14 architecture §3.1 — org and product to `cadre-api`, connection state to `cadre-relay`:

| Destination | Count | Routes |
|---|---:|---|
| `cadre-api` | 31 | `/workspaces` ×6 (POST, GET, GET/PATCH/DELETE `/:id`, `PUT /:id/archive-settings`), workspace members ×4, workspace projects ×2, `/projects/:id` ×2, project members ×4, checkouts ×2, invites ×3, auth keys ×3, `POST /enroll/machine`, device authorization ×2, `GET /users`, `GET /org` |
| `cadre-relay` | 9 | `GET /machines`, `GET /machines/:id/{sessions,keys,owner,fence,shares}`, `POST /machines/:id/{shares,key-grants}`, `GET /ice-servers` |

**Counts are stated per line and must sum to 40**; an earlier draft of this table claimed 29/11 against an enumeration totalling 30/10, and the two errors cancelled — so the acceptance check is per-destination, not on the total.

**`PUT /workspaces/:id/archive-settings` goes to `cadre-api`, against the connection-state heuristic**, for a routing reason that outranks it: leaving it on the relay splits the `/workspaces/*` prefix across two binaries, and a gateway can then no longer route by prefix. The relay only ever *reads* these settings (`FindWorkspaceArchiveSettings`, `archive_pgstore.go:60`), so `cadre-api` owning the write costs nothing.

With that move the path space partitions cleanly by prefix:

```
/auth/*  /users  /org  /workspaces/*  /projects/*  /checkouts/*  /invites/*  /enroll/*   → cadre-api
/machines/*  /ice-servers  /relay/v1  /archives/*                                        → cadre-relay
/health                                                                                  → both
```

**The gateway change is a work item, not a consequence.** One TypeScript origin becomes two Go binaries; Caddy must be given this table, with per-service health checks and a documented rollback, *before* the relay stops. §5 makes it a numbered step.

## 4. Authorization is ported as a policy table with a per-route matrix

Each of the 40 routes carries an authorization rule that today lives partly in `effectiveRole` and partly in the handler. Porting handlers one at a time invites drift, and a drifting authorization rule is a privilege hole rather than a bug. The rules are extracted into one Go table — route → principal kinds admitted → capability → scope → concealment status — which each handler consults rather than restates.

**Fifteen rule classes must be representable**, and the count matters: the first draft of this section named eight, all of them handler special cases. A full per-route pass (`docs/superpowers/notes/2026-08-16-authorization-matrix.md`) corrected three of those eight and found five more classes, four of which are invisible from `app.ts` entirely. The eight-class version would have produced a port that looked complete and had lost revocation.

Classes 1–8 are handler special cases:

1. **`canManageProject`** (`app.ts:262-270`): workspace owner/admin **or** project-member owner/admin. 5 routes.
2. **Self-machine rule**: a machine principal may read its own `sessions`, `owner`, `fence`, `shares`. **4 routes — not `keys`**: `GET /machines/:id/keys` (`app.ts:1632`) requires user kind, so a machine cannot read its own key grants. On `GET /machines` it is a **restriction, not a bypass** — a machine principal sees only itself.
3. **Machine-owner-only**: `POST /machines/:id/shares` requires `machine.ownerUserId === principal.id`; workspace admin is *not* sufficient. Named for the machine deliberately: there is no *workspace*-owner-only route among the 40.
4. **Sharee-or-owner**: `GET /machines/:id/keys` admits the owner or an explicit sharee, and specifically not workspace members.
5. **Grantee-or-manager**: `POST /machines/:id/key-grants` requires `canWrite` on the workspace **and** (`principal.id === grant.granteeUserId` or role in owner/admin).
6. **Owner-target refusal**: member mutation routes 409 when the target is the workspace owner, and reject `role === "owner"` in the body.
7. **Redeemable-role clamp**: invite consumption and enrollment may grant only `isRedeemableRole` roles — never `owner` — and enrollment never overwrites an existing membership.
8. **Concealment status, which is *not* uniform.** 29 of the 40 return 401 where 403 or 404 would be the naive choice — including non-obvious cases: a non-member *target* on the member PATCH/DELETE routes, a cross-workspace `keyId`, an owner with no public key. Three return 400 where 404 is naive. Two are exceptions: `PUT /workspaces/:id/archive-settings` returns **403** (`archive/routes.ts:246`), and `POST /machines/:id/key-grants` returns **404/403** (`app.ts:1653`) — which makes it a machine-enumeration oracle, since every sibling route conceals precisely to prevent that. Both exceptions are filed for decision (#104); neither may be transcribed by accident.
9. **Row-level collection filtering.** `GET /machines` evaluates `effectiveRole` per machine; `GET /workspaces` and `GET /org` return only what the caller belongs to; `GET /machines` additionally collapses to self for a machine principal. This is not a route-scoped capability and cannot be expressed as one — the table needs a per-row predicate slot. `GET /users` is the outlier: it admits **any** principal and returns the whole user directory (`app.ts:1699`). That is existing behaviour, and porting it unchanged is a decision, not an oversight — recorded in §9.

    > **Superseded — #104 item 1 was decided, and the other way.** The directory is scoped to the users the caller shares a workspace with, and machine principals are refused, on the same reasoning that narrowed `GET /machines`. `org.ListUsersVisibleTo` is the per-row predicate; the unscoped read this paragraph describes no longer exists in the port. The paragraph is kept as the record of what the port planned, since that is what makes the change legible.

10. **Credential-flow preconditions.** Auth keys carry revoked / expired / `maxUses` state; device authorization requests carry ownership, expiry and single-use state; invites carry single-use state. These gate the request *before* any `EffectiveRole` question and live in store methods rather than handlers.

Classes 11–15 are invisible from `app.ts`, which is why a handler-by-handler port loses them:

11. **Credential-validity authorization** (`auth.ts:207-235`) — the highest-consequence class, because it applies to **all 40 routes at once**. `RelayAuth.checkToken` enforces revocation via the authorization-epoch floor (`:214-227`), audience separation of user and machine credentials (`:283-295`), algorithm pinning where the header's `alg` *selects* a verifier and is never trusted (`:241-256`), and issuer pinning (`:279`). Two fail-closed subtleties must be copied exactly: a non-safe-integer `aze` is treated as **absent** rather than compared (`:217`), and a non-safe-integer *floor* rejects outright rather than reading as "no revocations" (`:223`). **A port that moves the 40 handlers and not this loses revocation on every route, silently, with all tests green.**
12. **Cross-scope containment**, enforced only in handlers while the store method it wraps validates nothing: the auth key must be in this workspace (`app.ts:1469` guarding `revokeAuthKey`, `store-prisma.ts:2074`), the grant's `machineId` must equal the path's (`:1651` guarding `upsertKeyGrant`), the machine and project must share a workspace (`:1189` guarding `createCheckout`). Each store method looks complete on its own and is not — this is the likeliest single porting hole in the whole surface.
13. **Schema-level privilege bounds**, expressed as Zod refusals so they never reach a handler: `RedeemableRole` (`relay.ts:460`), `ShareRole` excluding `owner` (`:337`), `maxUses ≤ INT32_MAX` (`:528`), `ttlSeconds ≤ AUTH_KEY_MAX_TTL_SECONDS` (`:529`). A Go binding written by hand loses all four.

    **The obvious remedy is a trap, and an earlier draft of this spec recommended it.** The remedy looks like "validate against the emitted JSON Schema artifact", but `packages/api/go.mod` does not depend on the schema module — the conformance runner is a separate module (`packages/protocol/go/go.mod`) — and `cadre-api` decodes bodies with `json.Unmarshal` into struct tags (`internal/server/recovery_writes.go:593`). A JSON Schema validator is **case-sensitive by specification**; `encoding/json` **case-folds**. Given `{"role":"member","ROLE":"owner"}` the validator reads `member` and passes, then the struct decode yields `owner`, because members apply in document order and the last case-insensitive match wins. Reproduced; see #105. Validator and executor disagree and no single component is wrong.

    `internal/relay` already solved this with `objectMembers` (`jsonmembers.go`), whose header records that the sibling `null` divergence — `{"targetUserId":null}` decoding to a zero value where Zod rejects — turned a targeted frame into a **scope broadcast**. The 31 routes moving to `cadre-api` must decode through that same exact-name path, and the bounds must be enforced on the decoded value. Schema validation may be added *behind* exact-name decoding, never in front of a case-folding one.
14. **Derived and propagated authorization** — decisions that leave the request. `computeMachineShares` (`effective-role.ts:61-86`) is a computed answer to "who may talk to this machine", served to clients *and* pushed to daemons; the `share` and `org` events re-derive a grantee's live rooms and a daemon's default role. The `userIds` argument of `emitOrg` is itself an authorization decision: who is allowed to learn that this happened.
15. **Infrastructure guards registered app-wide.** The complete inventory is three items — an `onRequest` hook that only sets `x-request-id` (`app.ts:302`), an error handler translating a writer-generation refusal to 503 (`:336`), and a global rate limiter (`:360`) **keyed by `request.ip`, not by identity**, with `GET /health` its only exemption. There is no `preHandler`, no decorator, no plugin guard. That the limiter is IP-keyed matters for the two routes whose only brute-force defence it is: `POST /auth/device/approve` (a 40-bit `userCode`) and `POST /enroll/machine`.

**Acceptance is a per-route matrix, not eight mutation tests.** Deleting a rule and watching one test go red proves the rule is reachable; it cannot detect a route omitted from the table, mapped to the wrong scope, given `CanWrite` where TypeScript required `CanManage`, or returning 403 where TypeScript concealed with 401. Each of the 40 routes gets rows covering: principal kind (user / machine / anonymous), role source (workspace member / project member / machine owner / share), target identity (self / other / owner), and expected status. Mutation testing is applied *on top* — this project has already found three tests that passed without exercising the behaviour they named.

## 5. Ordering

The fence's residual function (§1), the client transport dependency (§2.6) and the gateway split (§3) fix the order. Steps 1–5 may proceed in parallel; 6 onward are strictly sequential.

1. **Inventory cross-cutting HTTP behaviour** (§2.7) and the per-route authorization matrix (§4). Gates everything: it is the definition of done for steps 2–3.
2. **Widen the two partial store methods** (§2.2) — `ListWorkspacesForUser` to rows-with-roles, `FindProjectWorkspace` to the full project row.
3. **Port the 40 routes** to Go. The TypeScript relay keeps serving them; Go serves them in parallel, tested against the same vectors.
4. **Port the archive GC sweep, disabled by default.** Code and activation are separate steps: with both relays running, two sweepers would race on the same rows and S3 objects. The scheduler flag turns on at step 8, not before.
5. **Migrate the three clients** to `/relay/v1`, with the parity criteria of §2.6.
6. **Build the goose baseline and prove it on a fresh database** (§8). Bring up both Go services against a newly created database seeded from scratch, and run the full route matrix there. Because the data is disposable there is no reason to make the running system cross a schema boundary — the new schema is validated before it carries traffic, not after.
7. **Point the gateway at the two Go services** (§3), with health checks and a recorded rollback.
8. **Stop the TypeScript relay, and verify it is stopped — by a mechanism that exists.** The obvious procedure (stop admission, drain, terminate, confirm) assumes a drain the relay does not implement. Verified: there is **no `SIGTERM` or `SIGINT` handler anywhere in `packages/relay/src`**, and `deploy/relay.Dockerfile:36` is `CMD ["sh", "-c", "npx prisma migrate deploy && node dist/server.js"]` — so `sh` is PID 1, `docker stop` signals the shell, the shell does not forward, and node is SIGKILLed when the timeout expires. **A successful `docker stop` proves the shell exited. It proves nothing about node having finished a write.**

    Since the fence still exists at this step, use it rather than adding a shutdown path to a service about to be deleted: **bump the writer generation away from `cadre-relay` first**, which makes any surviving write fail its assertion rather than land, then stop the container, then gate step 9 on `docker inspect .State.Running` being false **and** `pg_stat_activity` showing no session from the relay's connection. Enable the GC scheduler from step 4 only after that gate passes. This is the moment the last TS writer dies — not the moment traffic moved.
9. **Delete the fence** on both sides, and the machinery of §1.
10. **Delete `packages/relay`**, `@node-rs/argon2`, `password.ts`, and the Prisma toolchain — after step 6 has committed the reference dump that outlives them (§8).
11. **Re-seed the development database and rebuild the clients**, reporting the new workspace id and machine auth key. The enrolled machine must be re-enrolled.

## 6. What `@node-rs/argon2` was, and why it goes

`@node-rs/argon2` is not a JavaScript implementation. It is `napi-rs` bindings over the RustCrypto `argon2` crate — `"description": "RustCrypto: Argon2 binding for Node.js"`, version 1.8.3, fourteen prebuilt platform binaries. There was never a pure-JS argon2 in this tree, so "use a native Rust library instead" describes what is already installed.

It has one consumer: `packages/relay/src/password.ts`, ten lines, imported only by `app.ts`. `cadre-api` owns password hashing via `golang.org/x/crypto/argon2` (`internal/password`, 374 LOC). The dependency dies with the relay and needs no replacement.

Two things not to confuse with it:

- `packages/crypto` uses **`hash-wasm`'s** argon2id for the recovery-share KDF, not `@node-rs/argon2`. It runs in the Tauri webview, which is why it is wasm. It stays, and `golden-vectors.test.ts` fences cross-implementation agreement.
- `password-contract.test.ts` proves Go can verify a PHC string `@node-rs/argon2` wrote. With no data to inherit it stops being load-bearing, but it is kept: PHC is a standard format, the test is cheap, and it documents an interoperability property a Rust daemon may want.

## 7. Cross-process visibility, which an in-process emit cannot solve

The first draft of this spec claimed that once Go served the membership routes, `VisibilityWatcher`'s poll could become a direct emission. **That is wrong, and wrong for precisely the reason the code it quotes gives.** `internal/relay/visibility.go:26-38` explains the poll exists because the `org` EventEmitter *"is an EventEmitter inside one Node process… this binary serves none of the routes that raise it."* §3 puts the membership mutations in `cadre-api` and leaves `VisibilityWatcher` in `cadre-relay` — so an in-process emit reproduces the same boundary, one binary further along.

What is actually at stake, given §2.3's finding that tokens carry no role claims: **not token authority, but live socket room membership.** A user removed from a workspace loses access on their next HTTP request automatically, but their open WebSocket stays in the rooms it joined until something evicts it. In TypeScript that something is `emitOrg` → `resyncVisibility` (`live-core.ts:346`). Across two binaries it must be a cross-process channel.

The channel already exists. The 2026-08-14 architecture §5 established a Redis projection bus for exactly this — derived state exchanged between the two services without a synchronous call — and the Go relay already runs `cluster.go`/`redisbus.go` for cross-node fan-out. `cadre-api` publishes a visibility-invalidation message on membership, share, key-grant and ownership mutations; the relay's existing subscriber applies it.

**The ticker stays as a backstop.** Redis pub/sub is lossy under a disconnected subscriber, so the poll becomes the floor rather than the mechanism, and its interval can lengthen. `checks.visibility: "stale"` remains meaningful — it now indicates the bus is failing rather than being the normal state.

## 8. Schema collapse

Prisma owns 26 tables in `public`; goose owns 5 in a configurable `api` schema. The split is not a preference — `migrations/00001_writer_generation.sql` states its reason: *"an unqualified CREATE lands there and cannot land in `public` — the schema Prisma diffs."* With Prisma gone the reason is gone. End state: **one schema, one migration tool, 23 + 4 tables** (`writer_generation` leaves with the fence).

The collapse is verified, not trusted, and the verification must outlive the tool it was derived from. A reference dump was taken on 2026-08-16 by applying all 22 Prisma migrations to a throwaway `cadre_baseline_test`:

```
docker exec cadre-dev-postgres-1 pg_dump -U cadre -d cadre_baseline_test \
  --schema-only --no-owner --no-privileges --no-comments -T '_prisma_migrations'
→ 1,068 lines: 26 tables, 34 indexes, 24 foreign keys, 0 enums
```

Three requirements follow, and step 10 of §5 depends on all three landing first:

1. **The dump is committed to the repository** as `packages/api/migrations/testdata/prisma-reference.sql`. Once Prisma is deleted it cannot be regenerated, so a dump living only on this machine is not a check.
2. **The normalisation is code, not the phrase "modulo intentional changes".** A committed allow-list names each permitted difference — the three dropped tables of §2.4, `writer_generation`'s departure, and the schema qualification change — and the diff test fails on anything not in it. An unexplained difference is a failure, which is the property `realschema.go:9-14` was written to provide and the reason its function is replaced rather than deleted.
3. **The fresh-database route matrix from §5 step 6 is the behavioural half.** A schema that diffs clean can still be wrong about a default or a constraint the ORM enforced in application code.

**Seeding is a named Go command, not an emergent property of the baseline.** A schema is not a seeder. `accounts.Session.BootstrapFirstAdmin` (`internal/accounts/bootstrap.go:106`) exists and creates the first admin; workspace, membership and auth key currently come from the relay's HTTP API. The re-seed path must be a Go command exercised at step 6, before step 10 removes the alternative.

## 9. Decisions

The per-route pass found thirteen places where current behaviour is defensible but unstated, plus two that are defects rather than choices. A rewrite either reproduces these or quietly changes them; both are decisions, and an unrecorded one is indistinguishable from a mistake.

**Filed for the owner, because they are product or security judgements** — the port does not proceed on these routes until they are answered:

| | Issue |
|---|---|
| Project-member routes let a project admin mint project owners, including users who are not workspace members and are invisible in every member list | [#102](https://github.com/AlayaCapybara/gear-cadre/issues/102) |
| Removing a workspace member never tells the daemon, which keeps the revoked role | [#103](https://github.com/AlayaCapybara/gear-cadre/issues/103) |
| `GET /users` tenancy; the key-grants enumeration oracle; the 403-vs-401 convention collision; the `/sessions` vs `/keys` ladder; the checkout create/delete asymmetry; share precedence downgrading workspace managers with no revocation path | [#104](https://github.com/AlayaCapybara/gear-cadre/issues/104) |

**Decided here, because each is strictly better with no observable regression:**

- **`RevokeAuthKey` takes both the workspace id and the key id.** The Prisma method (`store-prisma.ts:2074`) is `updateMany where: {id}` with no workspace predicate; the containment guard exists only in the handler's list-scan (`app.ts:1469`). Reproducing the store faithfully would drop the guard, and the resulting Go method would look complete.
- **`GET /machines/:id/fence` returns unclaimed defaults, not 404**, for a machine whose daemon has never connected — matching `store-prisma.ts:157-161`. A Go implementation modelling the fence as a nullable row would 404 on every such machine.
- **Authentication precedes the database read** on the three routes that currently invert it (`app.ts:1664`, `:1686`, `:1744`). Identical verdict, one fewer round trip for an unauthenticated caller, and on `/shares` it avoids a `computeMachineShares` fan-out.
- **`POST /auth/device/start` retries on a `userCode` collision** rather than 500ing, matching the `P2002` retry `createWorkspaceInvite` already has (`store-prisma.ts:1954-1978`).
- **`POST /invites` remains a 410 tombstone**, so an old client receives the documented status rather than a 404.
- **The `readUserPrincipal` / `readBearerPrincipal`-plus-kind-check divergence carries no meaning.** Both end in `sendUnauthorized`; the split across 33 and 3 routes is style. Recorded so the port does not read significance into it. The genuinely different admission checks are the four routes using `readBearerPrincipal` with **no** kind filter, and the three that admit `null`.

## 10. Opinion

The 2026-08-14 architecture was written to protect data. It did that carefully, and the 2026-08-15 rehearsal proved the procedure worked end to end against a clone of the real database. Deleting most of it a day later is not an admission the work was wrong; it is what happens when a premise is corrected. The right response to "there is no production database" is to notice how much of the design was load-bearing only for that premise, and remove exactly that much — which is why §1 separates deletion from replacement rather than claiming the larger number.

What survives the correction is the part that was never about data: `EffectiveRole`, the epoch-based revocation floor, the commit-visibility watermark, the raw-WebSocket protocol, the conformance vectors.

The two risks this spec carries are §2.6 and §7. The client migration is the only thing standing between "Go serves everything" and "the desktop app cannot connect", and sequencing it before the relay stops is the whole safety argument — it is also the step most tempting to skip, because the routes will already work when it comes due. §7 is the subtler one: the first draft got it exactly backwards, and the failure mode of getting it wrong is silent. A user removed from a workspace keeps receiving that workspace's session traffic on an open socket, and every HTTP check says they have no access.

## 11. Review triage

An independent review raised twenty findings. Confirmed and incorporated: the route-count contradiction (§3, arithmetic error, 29/11 against an enumeration of 30/10); the self-machine rule covering four routes not five and correctly excluding `keys` (§4.2); missing row-level filtering (§4.9) and credential-flow (§4.10) rule classes; per-route matrix instead of eight mutation tests (§4); the cross-process visibility error (§7, rewritten); the gateway split and prefix collision (§3); GC double-ownership (§5 step 4); drain-before-fence-removal (§5 step 8); schema proven before traffic rather than after (§5 step 6); reference dump committed before Prisma is deleted (§8); named seed command (§8); deletion vs replacement in the line count (§1); cross-cutting middleware inventory (§2.7); ws parity criteria (§2.6); overstated measurement in the route pipeline (§2.1), table counts (§2.2) and the GC ranking (§2.5).

**One finding rejected.** The review argued that porting CRUD without transactionally advancing the authorization epoch would let revoked members retain authority in existing tokens. Checked against `internal/tokens/issue.go:166-173`: `Claims` carries `iss, sub, aud, kind, iat, exp, aze` and **no role claims**. The 2026-08-14 architecture's §4.2 proposal to embed resolved authorization was never implemented, so roles are a live database read and removal takes effect on the next request; `BumpEpoch` correspondingly has no callers outside `tombstone.go:106`. The finding's valid residue — that *something* non-route-shaped must react to a membership change — is real and is §7, which concerns live socket eviction rather than token authority.

**One finding down-scoped.** The review called for a client compatibility window or minimum-version gate before retiring socket.io. With a single-operator deployment whose only clients are built from this repository, the requirement is a rebuild-and-reinstall step, which §5 step 11 names. The underlying point — that editing client source does not update an installed binary — is correct and is why the rebuild is a numbered step rather than an assumption.
