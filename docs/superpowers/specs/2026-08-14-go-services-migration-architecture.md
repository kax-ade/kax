# Go Services Migration — Architecture

**Date:** 2026-08-14
**Status:** Architecture decision. Direction approved by the user on 2026-08-14 (Go for both services, JSON Schema artifact, `cadre-api` owning identity); **this document has not yet been reviewed**, and the six implementation specs it names are not yet written.
**Question:** How should CADRE's server-side move from one TypeScript relay to two Go services — `cadre-api` (identity, org, product) and a Go `cadre-relay` (connection plane) — without a hand-transcribed second definition of the wire protocol?
**Components touched:** `relay`, `protocol`, `transport`, `cli`, `desktop`, `cadred`, `security`. A new Go service module -- it lives at `services/api` today -- and eventually a Go replacement for `packages/relay`.

**Companion docs:**

| Spec | Relationship |
|---|---|
| `2026-08-06-rust-engine-port-evaluation.md` | Prior art for a polyglot port of the *engine*. Its §4.4 framed the schema-drift question and named protocol churn as the deciding factor; §4.4's three-option table is the direct ancestor of §7 here. It explicitly excluded the relay — this document is the relay-side counterpart, and reaches the opposite conclusion because the churn number now exists (§2.2). |
| `DESIGN.md` §4.3, §4.6, §12 | §4.6 decided the relay/`cadre-api` boundary and the TS-first posture. §3 and §4 of this document **supersede** §4.6's "same stack, separate app" and its ownership split; §11 records why. |

**Evidence / opinion separation.** §2 is **measured on this machine on 2026-08-13/14** and reproducible from the commands recorded inline. §7.2 and §12.1 record subagent measurements, labelled with what was run. §3–§10 are **design**: they follow from §2 but are choices, not findings. §11 is **opinion**. Effort figures are labelled individually and are estimates.

---

## 1. Decision summary

1. **`cadre-api` (Go) owns identity, accounts, tokens, devices, recovery, and the whole org model** — workspaces, projects, membership, roles, invites, auth keys, machine enrollment.
2. **`cadre-relay` becomes a pure connection plane** and is *also* ported to Go — but only after its wire protocol and fan-out topology are fixed in TypeScript first (§8).
3. **The relay stops minting tokens.** Signing moves to `cadre-api` with EdDSA; the relay verifies against a cached JWKS (§4).
4. ~~**Authorization moves into the token.** Membership claims make `effectiveRole` a pure function, deleting 3–5 sequential Postgres queries from every room join (§4.2).~~ **Superseded 2026-08-18 (#154): authorization stays out of the token and moves to a snapshot lookup.** Tokens carry identity, lifetime and the lifecycle epoch (`aze`) — nothing about what the holder may do. The relay authorizes from an **authorization snapshot in Redis, one lookup per decision** — §4.2's `>4 KiB` fallback promoted to the only path — hydrated from the org tables rather than signed into a bearer token. ("Per join" is how the decision was phrased; the relay authorizes machine and archive routes too, and §4.2.1 says why they cannot be left behind.) Until that store is built the relay keeps resolving the lattice against Postgres per request, which is the *status quo* §4.2.1 measures as the motivation. §4.2 records the decision and §4.2.1 its price.
5. **The two services never make a synchronous call to each other on a hot path.** They share a Postgres *instance* but no tables, and exchange derived state through Redis projections (§5). **Amended 2026-08-18 (#154): "no tables" is "no shared *writes*" today, and the read coupling depends on a decision nobody has made.** Authorization without claims reads `Share`, `Machine`, `WorkspaceMember` and `WorkspaceProjectMember` — tables `cadre-api` owns. Right now the relay reads them directly on its request path, so those columns *are* its interface and a rename breaks authorization rather than only breaking `cadre-api`. Whether that is permanent turns on who hydrates §4.2's snapshot store: if `cadre-api` writes it, the relay consumes a projection schema and the table coupling ends; if the relay writes it, the coupling is permanent. That is open question 2 in §4.2 and it should be answered before anything is built on either assumption.
6. **The protocol gets a language-neutral artifact** — JSON Schema emitted from zod, a hand-written addendum for the four refinements, a fence test so a new refinement cannot land unmodelled, and a conformance-vector corpus both languages execute (§7). zod stays the authoring format.
7. **Clients do not change for specs 1–4** — Caddy routes by path prefix, so both services sit behind one origin (§3.2). **Spec 5 is a different matter: it is an explicit versioned client protocol migration** (§8.3), not a transparent one.

## 2. Measured baseline

### 2.1 The relay is not a lightweight microservice

Measured 2026-08-13 (`find packages/relay/src -name '*.ts' ! -name '*.test.ts' | xargs wc -l`):

| | |
|---|---|
| Source (non-test) | **8,202 LOC** across 31 modules |
| Tests | **8,641 LOC** across 31 files |
| Prisma schema | 362 lines, **23 models**, 21 migrations |
| REST routes | ~60 |
| Largest modules | `store-prisma.ts` 2,056 · `app.ts` 1,674 · `store.ts` 1,560 · `archive/routes.ts` 603 |

`DESIGN.md` §4.3 still calls the relay "deliberately dumb (~1.3k LOC reference exists)". The implementation is ~6× that. §4.6's boundary rule — "the relay only contains what must sit on the connection path" — was never enforced against the code.

### 2.2 Protocol churn: active and additive

Measured 2026-08-14 via `git log -- packages/protocol/src`:

| Window | Commits | Lines |
|---|---|---|
| June 2026 | 48 | — |
| Last 30 days | **32** (of 215 repo commits, ~15%) | **+4,576 / −121** |

(The insertion count exceeds the current 4,142-LOC source figure in §2.3 because `git log -- packages/protocol/src` includes the `*.test.ts` files that live in the same directory, and because some inserted lines were later moved or replaced. It is a churn signal, not a size measurement.)

The Rust evaluation (§4.4) recorded "none in the six weeks since 2026-06-26" and concluded the repo "cannot yet measure churn honestly." It can now: the protocol is **actively growing and 97.4% additive**.

This is the decisive input for §7. Additive churn means:
- Replacing zod as the source of truth would be the "expensive if it is still moving" mistake §4.4 warned about. **Rejected.**
- A lagging second-language implementation is *safe*, because both zod's default strip and Go's `encoding/json` ignore unknown fields, and unrecognized `ClientCommand`/`DaemonEvent` arms are dropped by design.

### 2.3 The protocol is portable in format, not in specification

Measured 2026-08-14 across `packages/protocol/src` (4,142 LOC, 15 files):

| Property | Value | Portability |
|---|---|---|
| Wire encoding | Plain JSON (`transport/src/frame.ts:5` is `JSON.stringify`) | Neutral |
| Scalars | String-only; base64 bytes, RFC 3339 timestamps (`primitives.ts:22`) | Neutral |
| TS-specific types | **None** — no `z.date`, `z.bigint`, `z.map`, `z.set`, `z.instanceof` | Neutral |
| Exported schemas | **264** (of 319 barrel exports) | Mechanical — all 264 convert, 0 throw (§7.5) |
| Message types | 120; `ClientCommand` 48 arms, `DaemonEvent` 34 arms | Mechanical |
| Discriminated unions | 10, all tag-on-string-literal | Mechanical |
| Recursive schemas | **None** (no `z.lazy`, no intersections) | Removes the worst codegen problem |
| `.refine`/`.superRefine` | **4** | Expressible as JSON Schema `if`/`then` (§7.2) |
| `z.preprocess` | **2** (input-mutating legacy migrations) | **Not expressible in any schema language** |
| `.default()` | **20** | JSON Schema `default` is annotation-only |
| Bare (untagged) union | 1 — `McpServerConfig` (`binding.ts:211`) | Needs manual dispatch in Go |
| Helper functions | ~30, of which 4 are non-trivial | Hand-port + vectors |
| Machine-readable spec today | **`.d.ts` only** | The actual defect |

The critical asymmetry: **the wire format is already language-neutral; the specification is not.** A Go implementer today must read TypeScript and transcribe by hand. That is the drift risk, and it is what §7 fixes.

Consumer coupling is shallower than it looks: **68% of 254 import sites are `import type`**, and `packages/adapter` is entirely type-only.

### 2.4 Hot-path costs that the migration must not inherit

Measured by reading `live.ts`, `effective-role.ts`, `store-prisma.ts`, `presence-redis.ts` on 2026-08-13:

| Path | Cost | Note |
|---|---|---|
| Per frame | **0 Postgres queries**, in-memory authz, no crypto | Genuinely well built; preserve this |
| `machine.join` | 3 queries min, 4 typical, **fully sequential** | Includes a duplicate `findMachine` (`live.ts:212` vs `effective-role.ts:19`) |
| `session.join` | 4–5 Postgres + **7 sequential Redis round trips** | 2 of the 7 are pure waste (`live.ts:233`/`236`) |
| `broadcast()` | **7 event types global** to `"clients"`, joined by every user socket (`live.ts:49-51`, `178`) | O(users) per event; also leaks every machine and user id |
| `GET /machines` | `listMachines()` + sequential `effectiveRole` per row (`app.ts:1504-1513`) | ~30k sequential queries at 10k machines |
| Presence keepalive | `2×sessions+1` sequential `EXPIRE` per socket per 30s | ~1,000 Redis ops/sec at 10k sockets |
| Process model | **One Node process.** No cluster, no replicas | `deps.online` (`Set`) and `advertisements` (`Map`) are per-process, blocking replicas |
| Socket count | **One relay socket per client per machine**; no multiplexing | Scales as users × machines |

Two correctness defects found while measuring, both of which this migration fixes rather than ports:

- **Share revocation has no effect on a live socket.** The frame path checks only `socket.rooms.has(...)` (`live.ts:247`); authorization ran once at join and nothing revalidates — not the frame path, not a timer, and `io.use` runs only on connect. Fixed by §4.3.
- **Presence counts race.** `addRelayViewer` reads at `presence-redis.ts:54` and writes at `:58` non-atomically; two nodes admitting one user lose an increment. Fixed by §9 (`HINCRBY`).

## 3. Ownership boundaries

### 3.1 What moves

| To `cadre-api` (Go) | Count | Stays in `cadre-relay` |
|---|---|---|
| Auth routes + token issuance + challenge store | 13 | socket rooms, frames, signaling, presence, uplink |
| Personal recovery | 9 | Machine/session liveness registry |
| Org recovery | 4 | **Fence arbitration** (needs a machine-authenticated socket) |
| Workspaces, projects, members, checkouts, invites | ~18 | **Archive chunk / keywrap / contents / rotate / fork** |
| Auth keys + machine enrollment | 4 | `/ice-servers` TURN credentials |
| `GET /machines`, `GET /org`, machine shares | 3 | Token **verification** only |
| Archive **settings** (workspace policy) | 1 | |

### 3.2 One origin, no client changes

Caddy routes by path prefix:

```
/auth/*  /workspaces/*  /projects/*  /org  /invites/*  /enroll/*  →  cadre-api
/machines/*  /archives/*  /ice-servers  /socket.io  /health      →  cadre-relay
```

Clients see a single origin and a single TLS certificate. No CORS, no service discovery, no client release coupled to the migration. This preserves §4.6's "deployment stays simple" while discarding its "same stack" clause.

**Scope limit.** This buys transparency for the **REST surface only** — the routes in §3.1 move without a client change because a path is a path. It buys nothing for §8's wire change: a socket.io client does not become a raw-WebSocket client because the origin is preserved. §8.3 handles that separately.

## 4. Token architecture

### 4.1 HS256 → EdDSA

`packages/relay/src/auth.ts` is 62 LOC and already has the exact seam: `issueToken` / `checkToken`, with a `Principal` of `{kind, id}`.

- `cadre-api` holds the Ed25519 private key and signs.
- The relay fetches the public key from `cadre-api`'s `/.well-known/jwks.json`, caches it by `kid`, and **cannot mint tokens**.

Symmetric HS256 would require sharing a signing secret between services — every verifier becomes an issuer. Rejected on least-privilege grounds.

**Rotation and transition (revised after review — §15, finding 9).** An earlier draft said only "rotation is a new `kid`; the relay refuses unknown-`kid` tokens", which is precisely the outage: publish a new key and every new token is rejected by relays holding a stale cache.

| Rule | Reason |
|---|---|
| `kid` is **required**; on unknown `kid`, refresh JWKS **once**, rate-limited, then decide | Avoids both the stale-cache outage and a refresh-per-forged-token DoS |
| Verification **pins** `iss`, `aud`, `alg`, and key `use` — never trusts the token's own `alg` | Algorithm confusion is the classic attack during a two-algorithm window |
| Both keys published for **max token lifetime + clock skew** before retiring the old one | Otherwise still-valid tokens are rejected |
| HS256 and EdDSA verified on **separate, explicitly bounded code paths**, with HS256 removable by config and removed on a dated deadline | A single "try both" verifier is where the leaked symmetric secret keeps working forever |

**Machine tokens get a separate audience (§15, finding 1).** A `kind:"machine"` token is minted with `aud: "cadre-relay-uplink"` and a disjoint claim schema carrying no `mach`/`ws` maps. `cadre-api` product routes reject that audience by default rather than relying on each route to remember. Principal kind is passed explicitly through every authorization call and never inferred from `sub` — the mutation test in §12.1 found the existing `kind` guard entirely untested, which is what makes this more than a theoretical tidy-up.

**Proof-of-possession is out of scope, and recorded as a pre-existing weakness (§15, finding 8).** A stolen machine bearer token is replayable from another host until it expires. This is true of the relay today with a 3600s TTL; dropping to 300s improves it 12×, and the F1 fence limits the damage a duplicate uplink can do. Binding the token to the machine key (`cnf`, plus a fresh nonce signature at socket open) is the real fix and is deferred to a follow-up rather than smuggled into this migration.

> **Since landed (issue #153).** The follow-up shipped: machine tokens carry `cnf.jkt` bound to `public."Machine"."publicKey"`, and the relay challenges an uplink for a nonce signature before admitting it. This paragraph is left as written because it records what *this* migration decided; `docs/relay-ws-protocol.md` §3.1 and `services/api/internal/relay/pop.go` are the current statement. The one part still true is the last sentence's premise about REST: `cnf` binds the credential, and only the socket handshake challenges.

### 4.2 Resolved authorization claims, not membership claims — **superseded 2026-08-18: claims withdrawn, snapshot store promoted**

> **The claims are withdrawn; the snapshot store is promoted to the only path.** Decided by the
> repo owner on 2026-08-18 in **#154**. Concretely:
>
> - **No token carries `mach` or `ws`**, ever. There is **no 4 KiB budget** and **no two-path
>   branch** — nothing to size, nothing to tune, no path that only gets exercised in production.
> - **Authorization is one lookup per join against the snapshot store in Redis.** The fallback this
>   section designed for `>4 KiB` is the design.
>
> The text below is kept, not deleted, because it is the reasoning that led here: §15's findings 3,
> 7 and 15 killed an even earlier claim design, and a section that simply vanished would invite the
> next reader to re-derive one or the other. Read it as the *route*, and this banner as the
> *destination*.
>
> **Why the budget went.** It was the hinge of this whole section and it was a guess. This section
> itself concedes that "`mach` grows with machine count, so the snapshot path is the expected path
> for large deployments" — which makes the number not a safety valve but the switch deciding **which
> code path is primary**, set without data. Removing the fork removes the guess.
>
> **Why the claims went, and the snapshot stayed.** The premise here is narrower than it reads:
> "Once machine identity lives in `cadre-api`, the relay does not have that mapping" is about
> **ownership, not reachability**. The two services share one Postgres *instance* (§5) and the
> relay's ownership fence is on **writes** — `relay.EffectiveRole`
> (`services/api/internal/relay/role.go:69`) resolves the entire four-layer lattice against
> `relay.Store` today, machine→workspace widening included. So the problem the claims solve is
> **latency, not knowledge**, and a bearer token is a bad cache for it: its entry is stale until the
> token expires or `aze` bumps it, which is exactly why §4.3 needed a durable epoch, a per-principal
> floor and a transactional outbox. A snapshot in Redis recovers **most** of that latency — one
> round trip rather than three-to-five queries — without putting authority in something the holder
> carries around. It does not recover all of it: the claims' figure was *zero* lookups, and this
> is one. §4.2.1 counts both.
>
> **What is kept:** `aze` survives, rescoped — see §4.3. And the Size cap paragraph's safety rule
> below — **an exact snapshot hit, fail closed on a miss with a distinct retryable error, a miss
> never indistinguishable from "this user has no memberships", hydration off the hot path** — stops
> being a fallback's footnote and becomes the single most important property in the design (§15
> finding 7). **What is closed, deliberately:** there is **no fallback to a direct Postgres
> resolution on a miss.** A miss denies, retryably. Anything else is the two-path branch coming
> back through the door marked "resilience", with the worse path being the one nobody exercises.
> Also closed: deploying the relay where it cannot reach this Postgres and this Redis — separate
> cluster, edge, multi-region — which is what signed claims would have bought.
>
> **What is unbuilt — which is most of it.** No snapshot store exists: no writer, no hydration
> path, no key schema, and — the load-bearing one — **no invalidation**. §4.2.1 says what that
> costs. Spec 3b's **epoch outbox stream** (§10) is the natural candidate mechanism, but calling it
> ready would be false: `BumpEpoch` has exactly one non-test caller today
> (`lifecycle/tombstone.go:106`), so nothing currently *emits* an event for a share grant, a
> membership change, or a machine move. The stream needs event production for every authorization
> mutation before it can invalidate anything.
>
> **What #154 did not answer, listed so the next spec meets it rather than assumes it:**
>
> 1. **What the snapshot contains** — resolved per-principal roles, or raw memberships the relay
>    still resolves? §15 finding 3's lattice problem does not disappear with the claims; it moves
>    into whichever component computes the role, and the machine→workspace binding still has to be
>    applied somewhere.
> 2. **Who writes it.** `cadre-api` owns the tables; the relay owns the join path. Whoever hydrates
>    determines whether the relay consumes org *columns* or a projection *schema* (§1 item 5).
> 3. **How a snapshot is identified and versioned.** The "exact hit" rule needs something to be
>    exact *about*. `asnap` was a claim as well as a rule, and the claims are withdrawn — so either
>    the store is keyed by principal and "exact" is restated as a freshness rule, or a version
>    travels somehow. Putting it back in the token would reintroduce a token-carried authorization
>    input, which is what this decision removed; that is an argument against, not a prohibition.
> 4. **Invalidation ordering** — see §4.2.1. This is where the design difficulty went.
>
> **What today's code does in the meantime.** `2026-08-16-delete-the-typescript-relay.md` §2.3
> records, as a verified fact it builds on, that "Go's tokens carry no role claims … roles are
> therefore a live database read on every request, and a membership change takes effect on the next
> request without any token invalidation" — and its §11 rejects a review finding on that basis.
> That is the *status quo*, not the target: the direct Postgres read is what the snapshot store
> replaces, and §4.2.1 measures it as the motivation.

#### 4.2.1 The motivation, measured — and what the snapshot store costs in return

**The motivation, counted on the shipped code rather than quoted from §1.** This is what a snapshot
lookup replaces, and it is the honest case for building one:

- `EffectiveRole` issues up to **three** sequential Postgres queries on the room path (`FindShare`,
  `FindMachine`, `FindWorkspaceMember`) and up to **five** when a project is named. The "3–5" in §1
  item 4 is the TypeScript relay's figure; the project layer is unreachable from `room` on both
  (`role.go`, layer-3 note).
- Nothing caches any of it: no cache in front of `relay.Store`, no per-connection memoization, and
  every authorization site (`server.go:887`, `machines.go:350`/`:473`/`:855`,
  `archive_routes.go:316`/`:1006`) goes through the same resolver.
- The indexes do not rescue it either. Each query returns at most one row — but that is result
  cardinality, not query cost: `FindShare`/`FindWorkspaceMember` filter on two columns
  (`pgstore.go:109`, `:126`) while the baseline provides only single-column btrees
  (`Share_machineId_idx`, `Share_userId_idx`, `WorkspaceMember_userId_idx` —
  `migrations/00003_public_baseline.sql`), so Postgres scans one column's candidates and filters
  the other.

**What the snapshot store costs, which is not nothing:**

- **A Redis round trip on every join.** Cheaper than three-to-five Postgres queries, but not free,
  and not a map lookup in memory the way a claim would have been. The claim design's "room join
  goes to **zero** queries" is not what is being bought; "one" is.
- **"Per join" is the phrase the decision came in, and it is narrower than the problem.**
  `EffectiveRole` is called from the machine routes and the archive routes as well as the room
  path (`machines.go:350`/`:473`/`:855`, `archive_routes.go:316`/`:1006`). Either all of them
  resolve through the snapshot or the relay keeps a direct-Postgres authorization path beside the
  snapshot one — which is the two-path branch again, wearing different clothes. Whatever builds the
  store must say which, and "join" in this section should be read as "authorization decision".
- **Redis is on that path, and the miss rule makes it sharp.** A miss must fail closed (§15
  finding 7), so an outage, an eviction, or a cold node **denies** rather than quietly falling
  back. That is correct, and it is a hard availability dependency: Redis is already a dependency
  (§5 projections, Phase 0c presence), so no new component — but a new thing that must be up for
  anyone to do anything.
- **It also makes Redis a thing that can *grant* access, which it is not today.** Presence and
  projections are advisory; an authorization snapshot is authority. A stale, mis-keyed, corrupted
  or tampered value is now a grant, and fail-closed-on-miss does not help — a wrong value is a
  hit. That pulls in questions this decision does not answer: who may write the keys, how they are
  isolated from the advisory ones, whether entries are integrity-protected, and what happens after
  a Redis restore from an older state — the resurrection hazard §5 already refuses to accept for
  the writer fence, for the same reason.
- **A snapshot has to be built, and it has to be invalidated.** None of it exists. **Invalidation
  is the load-bearing half**, and it is where the design difficulty went rather than where it
  disappeared: the claims' staleness problem is *relocated*, from "stale until the token expires"
  to "stale until the snapshot is invalidated". Spec 3b's **epoch outbox stream** is the plausible
  mechanism (§10), for the reason §4.3 gives — bare pub/sub loses a revocation across a restart or
  a partition, so the stream must be ordered, durable and replayable. It is unbuilt, and today
  nothing even *emits* an authorization-change event: `BumpEpoch` has one non-test caller, for
  tombstoning.
- **Freshness gets *worse* than the status quo, not better, and the window has a shape.** Today's
  direct read is always current — a role change lands at the very next request. With a snapshot,
  the old role keeps authorizing until the invalidation is committed, delivered, processed and
  visible; a consumer that is slow, restarting, partitioned, or processing out of order extends
  that window, and nothing bounds it by construction. So this is not merely "less fresh": it is a
  revocation interval whose upper bound is a property of the unbuilt delivery path. Whatever spec
  builds the store owes an ordering guarantee between the Postgres mutation and the next
  authorization, plus stated behaviour for delayed, failed, duplicated and out-of-order events.
- **The size problem is relocated, not solved.** `mach` grows with machine count whether it lives
  in a JWT or in a Redis value — that was the observation that made the 4 KiB budget matter in the
  first place. Moving it out of the token removes the *encoding* limit and the fork, not the
  growth: a principal-wide snapshot is a single value that can get large and hot, with the
  serialization, transfer, memory and eviction costs that implies. No budget is being set here;
  the point is that "no budget" is not the same as "no size".
- **Revocation is still not immediate, and a snapshot does not make it so.** A role change lands at
  the next lookup, but an already-joined socket keeps its rooms until something evicts it, because
  §2.4's finding that the relay never revalidates a live socket is untouched by any of this. A
  snapshot store makes the lookup **cheaper, not fresher**. Do not read "snapshot" as "live". The
  eviction mechanism is `2026-08-16-delete-the-typescript-relay.md` §7, and it is unbuilt.

**Not built by this decision:** no snapshot store, no writer, no invalidation, no index, no metric,
no resolver. This section records a direction and its price; the machinery is a separate spec.

#### 4.2.2 The withdrawn design, for the record

**Revised after review (§15, finding 3).** An earlier draft embedded raw membership maps (`ws`, `proj`, `shr`, `own`) and expected the relay to evaluate the lattice. That does not work: to authorize a join to machine `M` for a user who is neither its owner nor an explicit sharee but *is* a member of `M`'s workspace, the relay must know `M → workspaceId`. Once machine identity lives in `cadre-api`, the relay does not have that mapping, and would have to either deny ordinary workspace members or apply an unrelated workspace role to `M` — a cross-tenant hazard.

So `cadre-api` resolves the lattice and signs the **outcome**:

```json
{ "iss": "cadre-api", "aud": "cadre-relay", "sub": "...", "kind": "user", "kid": "...",
  "aze": 41,                                    // authorization epoch (§4.3)
  "asnap": "01J...",                            // authorization snapshot id
  "mach": { "<machineId>": "owner|admin|member|viewer" },
  "ws":   { "<workspaceId>": "owner|admin|member|viewer" }
}
```

`mach` is the **already-resolved** per-machine effective role, computed by `cadre-api` under the same 4-layer most-specific-wins precedence the relay uses today (machine share → machine owner → project member → workspace member). The relay performs a map lookup plus `canRead`/`canWrite`/`canManage`. Room join goes from 3–5 sequential Postgres queries to **zero**, and the relay never needs a machine→workspace binding because the binding was already applied.

`ws` is retained only for workspace-scoped operations that are not about a specific machine (archive settings enforcement, room scoping per §8.2).

**Atomicity.** All claims plus `aze` are read in a single repeatable-read transaction, so a token can never mix a new workspace role with a stale share and compute a role that never existed. **This survives #154 — transposed, not withdrawn.** Swap "token" for "snapshot" and the requirement is unchanged: a snapshot hydrated through independent reads can publish a combination of share, membership and ownership that never coexisted, and grant a role nobody was ever given. Whoever builds the store inherits this sentence.

**Size cap.** ~~The budget is measured on the **final encoded JWT**, not the raw claim JSON, default **4 KiB**. Above it, `mach`/`ws` are omitted entirely (never truncated — a partial map reads as a denial rather than as absent data) and `"claims": "snapshot"` is set.~~ **Struck 2026-08-18 (#154): there is no budget, no omission rule and no `"claims"` discriminator, because there are no claims to bound.** What follows it survives and is now the whole authorization design rather than a fallback's small print: the relay requires an **exact snapshot hit** in a store whose entry lifetime exceeds the token's, and **fails closed** on a miss with a distinct retryable error. A miss must never be indistinguishable from "this user has no memberships"; hydration happens off the hot path. (Read "exact-`asnap` hit" as "exact hit" — how a snapshot is identified once nothing pins it to a claim set is open question 3 above.) The last sentence is why the decision went this way at all: `mach` grows with machine count, so the snapshot path was always going to be the real path, and a budget only decided how long that took to find out.

### 4.3 Revocation: a durable authorization epoch

> **Rescoped by §4.2's withdrawal (#154, 2026-08-18), not deleted.** `aze` was doing two jobs.
> The half that invalidated **stale authorization claims** goes away with the claims — a role
> change takes effect at the **next lookup**, and once §4.2's snapshot store exists, at the next
> lookup *after the snapshot is invalidated*. Today, against a direct read, that is strictly better
> than waiting out a token TTL. Under the snapshot store it is better **only if invalidation
> completes**: an invalidation that is delayed, dropped or replayed out of order can hold a stale
> role open longer than a 300s token would have. Bounding that is a requirement on whatever builds
> the store (§4.2.1), not a property this section supplies. And either way it is *not* "immediate":
> an already-joined socket keeps the rooms it joined until
> something evicts it, because §2.4's finding that the relay never revalidates a live socket is
> still true. Getting that eviction right is `2026-08-16-delete-the-typescript-relay.md` §7, and
> it is unbuilt. The half that **disconnects live sockets on a lifecycle change** stays, and is still
> the only mechanism for it: §2.4 shows the relay never revalidates a live socket, so ownership
> transfer, machine deletion, suspension and credential rotation still need the epoch, the durable
> per-principal floor, and the outbox stream below. `aze` is already issued
> (`services/api/internal/tokens/issue.go`), and `BumpEpoch`
> (`internal/lifecycle/store.go:197`) has exactly one non-test caller today,
> `lifecycle/tombstone.go:106` — which is consistent with the claims never having landed, not with
> the epoch being unnecessary. The live-socket half of the
> problem is `2026-08-16-delete-the-typescript-relay.md` §7. Read this section as being about
> lifecycle, not roles — including the paragraph immediately below, whose "the same stale claims"
> argument now describes only the design that was withdrawn. Its durability point survives on its
> own: bare pub/sub loses a revocation across a restart or a partition whatever the token carries.

**Revised after review (§15, findings 2 and 6).** An earlier draft published `role.changed` on Redis pub/sub and had the relay "force re-auth". That does not revoke anything: the client re-authenticates with the *same unexpired token* carrying the *same stale claims*, and it verifies correctly. Pub/sub delivery is also not durable, so a relay restart or partition loses the signal entirely.

Instead:

1. Every principal has a durable **authorization epoch** (`aze`), incremented **in the same transaction** as any authorization-affecting change.
2. Tokens carry `aze`. The relay keeps a **durable per-principal floor** and rejects any token whose `aze` is below it, disconnecting live sockets for that principal.
3. Epoch bumps are published through a **transactional outbox** to an ordered, replayable stream — not bare pub/sub — so a relay that was down catches up rather than silently missing revocations. The floor is reconstructable from the stream.
4. Access-token TTL drops from 3600s to ~300s as defence in depth, absorbed by existing refresh-token rotation.

**The epoch covers lifecycle, not just roles.** Share revocation, workspace/project membership change, machine ownership transfer, machine workspace/project move, machine deletion, suspension, and credential rotation all bump it. A machine deleted in `cadre-api` while the relay still holds its fence, socket, and archive state is exactly the case a role-only signal misses.

Because §2.4 shows the relay never revalidates a live socket today, this is a net improvement — but only in the epoch form. The pub/sub form would have been theatre.

## 5. The `Machine` split and the projection bus

`Machine` is two things wearing one table.

| Field group | Owner | Store |
|---|---|---|
| `id`, `publicKey`, `name`, `ownerUserId`, `workspaceId`; `Share` | `cadre-api` | Postgres (Go-owned tables) |
| `fenceEpoch`, `fenceWriterId`, `fenceClaimedAt`, conflict counters | `cadre-relay` | **Postgres only** — never Redis |
| online, `lastSeenAt`, advertisements | `cadre-relay` | Redis (ephemeral) + Postgres (durable last-seen) |

~~The relay never needs the identity half for authorization, because §4.2 hands it the *resolved* per-machine role~~ — **not after #154 (§4.2).** No token hands the relay anything. The resolved role comes from the authorization snapshot in Redis once that exists, and from a direct read of the identity half meanwhile — `relay.EffectiveRole` needs the machine→workspace binding to resolve the lattice, and it is in the same Postgres instance. Either way the binding is read rather than signed. Ownership is still `cadre-api`'s: the relay's fence is on **writes**, so this is a read of a table it does not own, which this section's shared-instance assumption already permits. An uplink authenticates with the machine keypair, so `sub` **is** the machineId.

**The fence stays in Postgres under a transaction, by explicit requirement (§15, finding 4).** `claimMachineFence` (`store-prisma.ts:930`) is already a `$transaction` with a comment stating why: "two hosts racing their claims must not both read the old mark and both conclude they took the lease." That property is load-bearing and must not be relaxed. An earlier draft's "Redis + Postgres" was ambiguous enough to read as permission to move the epoch into Redis, where eviction would create an ABA case and let a superseded lease become valid again. **The epoch is monotonic, durable, and acquired by transactional compare-and-set. Archive confirms recheck it in the same transaction.**

**The projection bus.** Derived state crosses the boundary through Redis, never through synchronous HTTP:

| Projection | Writer | Reader |
|---|---|---|
| `machine:<id>:liveness` (online, lastSeenAt, advertisements) | relay | `cadre-api`, for `GET /machines` |
| `workspace:<id>:archive-settings` | `cadre-api` | relay, to enforce policy |
| `role.changed` pub/sub | `cadre-api` | relay, to force re-auth |

**Liveness (revised after review — §15, finding 10).** Three rules, because the naive version both flaps and makes "offline" unrepresentable:

- **Epoch-guarded writes.** Each liveness write carries the connection epoch and is applied atomically only if it is the current one, so a dying socket cannot overwrite a replacement's advertisements or extend its TTL.
- **Expiry on multiple missed heartbeats plus jitter**, not "slightly longer than the 30s touch interval" — one delayed touch must not evict a healthy machine.
- **Three distinct states, not two.** Redis absence means *unknown* (evicted or relay outage). A durable `lastSeenAt` plus an explicit offline record in Postgres, written on clean disconnect, is what makes *confirmed offline* expressible. An earlier draft's "missing always means unknown" left a dead machine permanently unknown.

**Archive settings (revised after review — §15, finding 5).** Policy is not liveness, so it gets no TTL — but "no TTL" without ordering means a lost publish leaves the relay enforcing a revoked policy forever. So: settings are written to the outbox in the same transaction as the row, carry a **monotonic version**, and the relay **fails closed** (refuses archive writes with a retryable error) when its version is absent or older than the token/stream position implies. The relay applies a readiness barrier before serving archive traffic after a restart, rather than serving from an unhydrated view.

Putting liveness in Redis also fixes the per-process `deps.online`/`advertisements` state that blocks relay replicas today (§2.4).

## 6. The archive split

Archive responsibilities divide on fence coupling, not on convenience:

- **Settings** (`archiveEnabled`, retention, `recoveryMode`, `orgRecoveryPublicKey`) are workspace policy → `cadre-api`, projected to the relay.
- **Operations** (create, chunk register/confirm, keywraps, contents, rotate-key, fork, status) present a writer lease and return `identity_fenced` / `lease_not_established`. They are coupled to fence state the relay owns → **stay in the relay**.

The alternative — move fence state to Go as well — would put the duplicate-identity arbiter behind a network call from the socket that claims the lease. Rejected. This is the least clean part of the design and is recorded as such.

### 6.1 Presigned uploads currently escape the fence — a live bug

**Found during review (§15, finding 11), then verified against source.** Object keys are server-generated, so the "caller-controlled key" concern is unfounded: `routes.ts:431` calls `deps.archive.objectKeyFor({ workspaceId, sessionId, keyId, index })` using the archive row's own `workspaceId`.

But that key is **deterministic and contains no fence epoch**. Two writers for the same `(sessionId, keyId, index)` compute the *same* object key, and a presigned PUT remains valid for `ARCHIVE_URL_TTL` regardless of lease state. So:

> Writer A registers a chunk and receives a presigned PUT. A loses the lease to writer B. A's URL is still valid and still points at the object B writes. **A can overwrite B's chunk**, and rejecting A's later `confirm` does not undo the object write.

This is a defect in the shipped relay, not an artefact of the migration. The fix belongs with the archive work and is independent of the language change:

- Presign only **immutable, relay-generated staging keys** that include the machine id and the **fence epoch**, so a superseded writer physically cannot address the current writer's object.
- Bind size and content-hash constraints into the presign where the S3 API allows it, and keep the TTL short.
- Publish a chunk to its final key only through the transactional confirm, which rechecks the current epoch in the same transaction (§5).

Because this is a live bug, it should be fixed in TypeScript ahead of the migration rather than carried into Go — the same reasoning that puts §12.1.1 and §8 before their respective ports.

## 7. The protocol artifact

### 7.1 Pipeline

Authoring stays in zod (§2.2). The build gains an emission step:

```
zod source
    │  target: jsonSchema7, then rewrite $schema -> 2020-12    (§7.5 finding 1)
    │  removeAdditionalStrategy: "strict" for the permissive variant  (finding 2)
    │  post-pass: hoist the 29 deep $refs into named $defs     (finding 3)
    │  splice: refinements.json — the 4 hand-written if/then rules
    v
 +--------------------------+------------------------------+
 | protocol.schema.json     | protocol.codegen.schema.json |
 | permissive — validation  | additionalProperties: false  |
 | (TS + Go at runtime)     | — struct generation only     |
 +----------+---------------+---------------+--------------+
            |                               |
   conformance vectors             Go structs + ApplyDefaults
   (executed by TS *and* Go)       + 2 hand-written envelope
                                     unmarshallers
```

### 7.2 The pivotal choice: refinements as `if`/`then`

All four refinement sites are cross-field conditionals that JSON Schema draft 2020-12 expresses natively. Hand-writing them as `if`/`then` means a **standard validator enforces them in any language** — no per-language predicate porting, now or ever.

Confirmed by measurement (§7.5): all four are expressible, and a differential fuzz of 20,000 inputs found **0 divergences** between the hand-written rules and zod. The same fuzz against the artifact *without* the rules diverged on **4,946 of 20,000** — so the loss is silent and affects roughly a quarter of random traffic.

### 7.3 Three safeguards

The failure mode here is a schema that *looks* complete. Each safeguard targets one class of silent loss:

1. **Fence test.** Scans zod source for `.refine`/`.superRefine`/`.preprocess` and fails if any site lacks either a mapping to a schema rule or an explicit "unportable — covered by vectors" entry. A new refinement cannot land unmodelled. This follows the existing instinct behind `RELAY_SOCKET_OPTIONS` (`live.ts:26-36`): "a ceiling written only in `server.ts` is a ceiling no test exercises."
2. **Defaults.** Emitted as JSON Schema `default` and compiled into a generated Go `ApplyDefaults` per type. Two of the 20 carry real weight — `state: "dead"` (`events.ts:255-268`) and `RegistrySession.state` (`relay.ts:88-104`) — both documented as deliberate reversals whose other value was wrong.
3. **Conformance vectors.** `{schema, input, expect}` triples in a JSON corpus, executed by both a vitest runner and a `go test` runner. This is the **only** mechanism that covers the 2 `z.preprocess` legacy migrations (`stateFromLegacyClass`) and the ~30 helper predicates, none of which any schema language can express.
4. **Strip-semantics fence** (added after §7.5 finding 2). A test asserts that every schema whose zod `unknownKeys` is `"strip"` emits **without** `additionalProperties: false` in the permissive artifact, and that the only two retaining it are the genuine `z.strictObject`s. Without this, a future emitter upgrade silently re-inverts forward compatibility and Go peers begin rejecting newer TypeScript messages.
5. **Artifact determinism check** (added after finding 3). The emitter runs twice with the export list reversed; the two artifacts must be byte-identical after normalization. This catches the deep-`$ref` anchoring that otherwise churns 20 of 264 `$defs` when an unrelated export is added.
6. **Differential fuzz as a standing gate.** The 20,000-input ajv-vs-zod comparison that validated the four rules (§7.5) becomes a CI job, not a one-off. It is what turns "the schema matches zod" from a claim into a measurement, and it must carry its own negative control: with the rules removed it diverges on thousands of inputs (4,946 under the measuring harness's input distribution, 2,970 under the implemented one — the two sample different field spaces, and both are valid controls).

   **A fuzz gate can agree vacuously, and did.** During implementation, `RelayFrame.type` turned out to be `z.literal("relay.frame")` — a value the generator never produced — so every candidate was rejected by both engines and the target reported 0 divergences *even with the rules removed*. The gate must therefore assert that **each target accepts at least one input**, or it silently measures nothing. This is the failure mode the whole fence strategy exists to prevent, found inside the fence itself.

### 7.4 Scope

`relay.ts` holds 112 of 264 schemas and is mostly HTTP control-plane DTOs — which is exactly what `cadre-api` serves, so it is in scope from day one. A Go relay later needs a much smaller set: `RelayFrame`, `UplinkMessage`, `RegistryEvent`, `KeyGrant`, plus the size constants.

### 7.5 Measured: emission works, and the biggest hazard was not the refinements

Measured 2026-08-14 in a scratch package against the built `dist/index.js`, with `zod-to-json-schema@3.25.2`, `ajv@8.20.0`, `zod@3.25.76` (the workspace's `^3.23.8` resolves to 3.25.76). Nothing was installed into `packages/protocol`.

**Conversion succeeds completely.** 319 barrel exports, of which **264 are zod schemas; 264 converted, 0 threw.** Artifact size under the validated recipe: **67 KB minified**, 264 `$defs`.

**The four refinements are expressible, and this is now proven rather than asserted.** Each was hand-written as draft 2020-12 `if`/`then` and cross-checked three ways (expected vs ajv vs zod): **22 of 22 cases agree.** A seeded differential fuzz of **20,000 structured inputs found 0 divergences**; the same fuzz without the rules produced **4,946 divergences** across all four sites. `pattern: "\\S"` is an exact match for `.trim().length > 0`, since JSON Schema uses ECMA-262 regex whose `\s` is precisely what `String.prototype.trim` removes.

Four findings change the plan:

**1. There is no draft 2020-12 target — and the 2019-09 target produces an unloadable artifact.** `zod-to-json-schema`'s targets are `jsonSchema7 | jsonSchema2019-09 | openApi3 | openAi`, and the 2019-09 path emits the **draft-4 boolean form** of `exclusiveMinimum`/`exclusiveMaximum` at 11 sites, which ajv 2020 rejects outright (`must be number`). The counter-intuitive but measured fix: **emit with `target: "jsonSchema7"` and rewrite `$schema` to 2020-12.** That compiles **264/264 under `ajv/dist/2020` with `strict: true`**. Safe here because the package has no tuples, no `z.lazy`, no `z.date`, and no `dependencies` keyword — verified by census.

**2. `additionalProperties: false` on nearly every object schema inverts the forward-compatibility policy.** This is the most consequential finding, and it is not about refinements at all. There is **zero** `.strict()` in the source, yet the emitter adds `additionalProperties: false` to every plain `z.object`. Zod *strips* unknown keys; the artifact would *reject* them. Measured: `SessionSummary` plus an unknown field passes under zod and fails under the raw artifact.

(Two independent measurements framed the count differently — 215 of 264 `$defs` affected, versus 207 top-level `strip` objects out of 210 — because one includes nested objects. The claim both confirm, and the one the fence asserts, is that **exactly two** schemas legitimately keep `additionalProperties: false`: `AgentPtyTarget` and `ShellPtyTarget`.)

That directly contradicts the additive-compatibility rule this whole migration rests on (§2.2, and the policy stated at `binary.ts:12-15`): **a naive artifact would make a Go peer reject every message from a newer TypeScript peer.**

**The fix is a built-in option, not a hook.** Reading `zod-to-json-schema`'s object parser shows `additionalProperties` is decided from zod's `unknownKeys`: `strip` yields `rejectedAdditionalProperties` (`false`) unless `removeAdditionalStrategy === "strict"`, in which case it yields `allowedAdditionalProperties` (`true`). So the permissive and codegen artifacts differ by **that one option**, and genuine `z.strictObject`s keep their `false` automatically because they take the `strict` branch. An earlier draft proposed a `postProcess` hook gated on `def.unknownKeys`; it works, but the option is simpler and cannot drift from the parser's own logic. Verified in implementation: under `"strict"`, exactly two `$defs` retain `additionalProperties: false`.

**3. The artifact is not stable across rebuilds.** 29 of 445 `$ref`s are deep JSON pointers into *another* definition's properties (e.g. `WriterLeaseFields.fenceEpoch → #/$defs/ArchiveKeyWrapPostRequest/properties/fenceEpoch`), because the emitter dedupes shared zod instances by pointing at wherever it first saw them. Reversing the export order changed **20 of 264 `$defs`**. So adding one export churns unrelated parts of a committed artifact, and no Go generator will derive a type name from such a pointer. Shared leaves must be hoisted into named `$defs` in a post-pass.

**4. `z.preprocess` does not merely vanish — it inverts.** Zod accepts a legacy `{class: "human-started"}` row and derives `state`; the raw artifact **rejects** it as an unknown property. So the two preprocess sites are not just uncovered by the schema, they are actively contradicted by it. `stateFromLegacyClass` must be reimplemented in Go and is covered only by conformance vectors.

Two smaller consequences: **no documentation travels** (`.describe()` count is 0, so the artifact carries no `description` — the JSDoc that constitutes the real spec stays in TypeScript), and **`format` assertion is off by default in 2020-12** for both ajv and the Go validator, so `Timestamp`'s `date-time` is not enforced unless the vocabulary is opted into.

**The residual gap is asymmetric, and that is the safe direction.** Measured during implementation: the permissive artifact accepts some inputs zod rejects — `startedAt: "hello"` passes the artifact (unenforced `format`) and fails zod; `.default()` values are annotations no validator applies; and zod *removes* unknown keys where the artifact merely tolerates them, so a Go peer round-tripping a message echoes back fields a TypeScript peer would have dropped. What the fences guarantee is the opposite direction: **nothing zod accepts is rejected by the artifact.** A second implementation is therefore never more permissive than the protocol on the constraints that carry security weight, but it is not yet a complete substitute for zod, and the conformance corpus — not the schema — is what closes the remainder.

One trap worth recording because it inverts the obvious reading: an implementer who validates a legacy `{class: "human-started"}` row against the *permissive* artifact sees it **accepted** (`additionalProperties: true` waves the key through) and may conclude no pre-decode transform is needed — then silently reports `dead` for a live session. Only the codegen artifact rejects it. The corpus now asserts that divergence rather than describing it.

### 7.6 Go-side toolchain

**Validator: `santhosh-tekuri/jsonschema/v6`.** 2020-12 is its default dialect and `if`/`then`/`else` is part of the required applicator vocabulary it claims full test-suite compliance against. Two caveats to configure: `format` and `contentEncoding` assertions are disabled by default (§7.5), and its extension API can register a real `discriminator` keyword — worth doing rather than letting the validator try 48 branches.

**Struct generation needs two artifacts, not one.** The measured constraints collide:

- `atombender/go-jsonschema` and `omissis/go-jsonschema` are **the same tool** (a repository transfer, not a fork) and it is **draft-07 only** — disqualified for an `if`/`then` 2020-12 artifact.
- `~emersion/go-jsonschema` supports 2020-12, but **only generates structs for objects with `additionalProperties: false`** — exactly the keyword finding 2 requires deleting.

So the emitter produces **two outputs from one source**: a *permissive* artifact for runtime validation (with `additionalProperties` relaxed per finding 2) and a *codegen* artifact retaining `false` purely to drive struct generation. They must be generated in the same pass so they cannot drift.

Three further limitations to plan around:

1. **The 10 discriminated unions emit as `anyOf` with no `oneOf` and no `discriminator`.** Since `anyOf` does not require uniqueness, a try-each-branch unmarshaller for 48-arm `ClientCommand` and 34-arm `DaemonEvent` is both slow and capable of selecting the wrong branch. **Hand-write those two envelope unmarshallers against the `type` discriminant; generate only the leaf structs.**
2. `SpawnTarget` and `ArchiveUnwrapMaterial` have **inline** union members because their branch objects are not individually exported. Export those 6 branches from the barrel and all 10 unions become uniformly `$ref`-based.
3. `default` is an annotation, so the generator will not apply it — a Go peer would see `state: ""` instead of `"dead"`. This is what §7.3's generated `ApplyDefaults` exists for.

**Unverified and flagged:** the generator comparison comes from search summaries, not from reading the tools — network egress was blocked in the measuring environment. Running `~emersion/go-jsonschema` against the recipe artifact and reading the generated Go is a ~30-minute check that gates spec 1.

## 8. Wire migration: socket.io → raw WebSocket

### 8.1 Why the relay cannot leave socket.io unilaterally

socket.io appears in **five packages**: `relay` and `cli` (server), `client`, `daemon`, `transport` (client). The client and daemon are socket.io *clients*, so a Go relay forces a decision about the wire.

| Option | Assessment |
|---|---|
| Reimplement socket.io v5 in Go | `googollee/go-socket.io` carries maintenance risk, and `@socket.io/redis-adapter`'s cross-node protocol would need reimplementing too. Third-party risk on the wire the product depends on. **Rejected.** |
| **Raw WebSocket + the existing frame protocol** | Rooms and cross-node fan-out become in-house. Precedent exists in-repo: `transport/src/server.ts` (270 LOC) + `frame.ts` (30) + `binary-frame.ts` (215) is a working raw-WS JSON frame protocol already used on the local daemon↔client seam. **Chosen.** *Estimate: 2–4 weeks, medium confidence — matches the Rust evaluation's independent figure for the same work.* |
| TS socket.io shim in front of Go | Keeps Node on the hot path. **Rejected.** |

Reuse `frame.ts`'s JSON envelope and `CDR1` binary framing verbatim rather than designing a third format.

### 8.2 Fix the topology in the same spec

The wire migration is the natural place to fix §2.4's fan-out defects, because it rewrites the same code:

- Replace the global `"clients"` room with `workspace:<id>` scoping. Turns O(users) into O(workspace) and closes the id leak.
- Multiplex machines onto one socket per client. The protocol already permits it — frames carry `machineId`, and one socket can join many `machine:*` rooms.
- Pipeline presence; `HINCRBY` for viewer counts; use the merged list `addRelayViewer` already returns.

Doing this in TypeScript, before the language change, means the fan-out fix is verifiable against the existing test suite and the new protocol is debugged against a known-good runtime. **Changing the wire and the language simultaneously leaves no reference implementation to diff against.**

### 8.3 Spec 5 is a versioned client protocol migration

**Revised after review (§15, finding 14).** An earlier draft implied §3.2's single origin kept clients unaffected throughout. It does not, and the gap is larger than the transport swap:

- A socket.io client cannot speak raw WebSocket, whatever the origin.
- Socket multiplexing changes the client's model from *one transport per machine* to *subscription messages on one transport*, which changes reconnection, acknowledgement, ordering, and backpressure behavior — not just the framing.

So spec 5 runs as a dual-stack migration:

1. The relay serves **socket.io and raw WebSocket concurrently**, on distinct paths.
2. Capability negotiation at connect; the existing `ClientHello.protocolVersion` mechanism and the `4426` mismatch close code (`version.ts:12`) already provide the refusal semantics, and §2.3's "absent means accept" rule grandfathers current clients.
3. Compatible clients ship **first**; adoption is measured before socket.io is retired.
4. socket.io is removed only after the old-client window closes — a dated deadline, not "when convenient."

This makes spec 5 the longest-lived of the six, and the only one whose completion is gated on client adoption rather than on merged code.

## 9. The Go relay

After §3 and §8, what remains is small and mechanical:

| Component | LOC (TS) | Go notes |
|---|---|---|
| Presence | 222 | `HINCRBY` + one pipeline replaces 7 sequential round trips and the race |
| Registry / liveness | ~200 | CRUD + Redis |
| Fence arbitration | 70 | DB compare-and-set |
| Archive chunks + presigned S3 | 687 | `aws-sdk-go-v2` presigner |
| Token verification | ~15 | `golang-jwt` + JWKS cache |
| `/ice-servers` | 15 | HMAC-SHA1, stdlib |
| Health / config / logging | 806 | Straightforward |
| Rooms + fan-out | (rewritten in §8) | Ported from the raw-WS implementation |

**Why Go helps here specifically.** The relay's scaling problems decompose into three, and Go addresses two:

| Problem | Language-fixable |
|---|---|
| Unscoped `broadcast()` | **No** — algorithmic. Go inherits the wall. This is why §8.2 must precede §9. |
| Single event loop; per-process `online`/`advertisements` | **Yes, natively.** Goroutines share memory under a mutex, so one process uses all cores without forcing that state into Redis. |
| Sequential I/O — unpipelined Redis, serial Postgres | **Yes, naturally.** `errgroup` makes the parallel version the obvious one to write. |

Plus per-connection goroutines make **per-socket backpressure and rate limiting** natural — the relay has none today — and lower per-connection memory bounds the `sockets × 1 MiB` buffer exposure (`relay.ts:242-244`).

## 10. Sequencing

| # | Spec | Depends on | Ships value alone |
|---|---|---|---|
| # | Spec | Depends on | Ships value alone |
|---|---|---|---|
| 1 | **Protocol artifact** — JSON Schema, fence test, conformance vectors | — | Yes: a machine-readable spec and a drift fence for TS-only work |
| 1b | **Oracle hardening** (§12.1.1) — the missing authorization-wiring tests. TypeScript. | — | Yes: fences two authorization paths that are correct but unverified |
| 1c | **Archive fence fix** (§6.1) — epoch-scoped staging keys. TypeScript. | — | Yes: fixes a live bug in the shipped relay |
| 2a | **Relay verifier first** — JWKS client, `iss`/`aud`/`alg` pinning, bounded HS256+EdDSA dual paths, `aze` floor plumbing. TypeScript, no issuer change. | 1b | Yes: hardens existing verification |
| 2b | **`cadre-api` identity** — accounts, devices, challenge/verify, refresh, EdDSA issuance. Tokens carry `sub`/`kind`/`aze` **only — no authorization claims, and since #154 that is the final claim set, not an interim one.** | 1, 2a | Yes |
| 3 | **Org + machine identity transfer** — workspaces/projects/members/shares/machine identity move; FK inventory (§10.1.1); tombstone lifecycle; writer-generation cutover; relay reduction | 2b | Yes |
| 3b | ~~**Enable resolved claims** — `mach`/`ws` in tokens~~ **cancelled 2026-08-18 (#154)**; **the other two thirds of this row survive and are now the whole of it: the authorization snapshot store** (promoted from `>4 KiB` fallback to the only path — §4.2) **and the epoch outbox stream**, which is both lifecycle revocation (§4.3) and the plausible invalidation mechanism the snapshot needs. Rewrite this spec around those two; do not carry the claims or the budget into it. | 3 | Yes: replaces 3–5 queries per join with one lookup |
| 4 | **Recovery migration** — personal + org recovery, 13 routes | 2b | Yes |
| 5 | **Wire migration + fan-out fix** — socket.io → raw WS, scoped rooms, multiplexing, dual-stack client negotiation (§8.3). TypeScript. | 3 | Yes: fixes the 10k-user ceiling regardless of language |
| 6 | **Go relay** | 5 | Yes |

**Why 2a precedes 2b (revised after review — §15, finding 13).** An earlier draft had one spec 2 that both issued EdDSA tokens *and* embedded membership claims. Both halves were mis-ordered:

- **Verifier before issuer.** If `cadre-api` starts signing EdDSA before every relay can verify it, every new token is rejected. The verifier ships first and accepts both algorithms; the issuer flips second; HS256 is retired last, after all pre-flip tokens have expired.
- **Claims after the data.** Resolved `mach` claims require the org model, machine identity, and shares that only move in spec 3. Issuing them in 2b would mean `cadre-api` reading tables it does not own, or emitting `"claims":"snapshot"` with nothing to hydrate from. So 3b, not 2b. **Half moot since #154 (2026-08-18):** the ordering was right, and the claims it ordered are cancelled. 2b's claim set — `sub`/`kind`/`aze` and nothing else — is now the final one rather than an interim one. The dependency survives regardless: 3b's **snapshot store** is hydrated from the org model, so it still cannot precede spec 3.

Specs 1, 1b, and 1c are mutually independent and can run in parallel. 4 may run in parallel with 3 once 2b lands. 5 needs 3 but not 3b.

### 10.1 Data migration

**Ownership transfer, not copy.** Per table group: `cadre-api` deploys read-only → verify equivalence → transfer the writer generation → later, once the rollback window closes, delete the relay's routes and Prisma models.

**A routing flip is not a writer flip (revised after review — §15, finding 12).** Under a rolling deploy, old relay pods keep serving after a routing change, and a request admitted before the flip can commit after Go starts writing. Two writers on one table group is exactly what this design claims to avoid. So ownership changes through a **database-enforced writer generation**, not through Caddy:

1. Each table group carries a writer-generation row. Every writer asserts its generation in the same transaction as its write, so a stale writer's commit fails rather than racing.
2. Cutover order: stop admission for the group → drain in-flight transactions → bump the generation → enable Go writes.
3. **Rollback stays possible for at least one release.** Schemas remain backward-compatible and the relay's readers keep working for one rollback window, with a defined reverse handoff (bump the generation back). Routes and Prisma models are deleted in a *later* commit than the write flip — an earlier draft deleted them in the same commit, which made rollback a code revert plus a schema guess.
4. Goose baselines from a **verified schema checksum**, and Prisma migration execution is disabled for transferred groups before the first Goose migration runs, so two tools never both believe they own a table's DDL.

### 10.1.1 Cross-boundary foreign keys

> **Superseded 2026-08-15 — this section undercounts by a factor of five.** Enumerating `@relation` finds only the *enforced* half of the coupling. A full sweep against both the schema file and the live database found **19 objects crossing the line**, and the two most dangerous classes are absent from the table below. See `docs/superpowers/notes/2026-08-15-relay-cross-boundary-constraints.md`, and §10.1.2 for what changed.

**Verified 2026-08-14** by enumerating `@relation` in `prisma/schema.prisma`. Four FKs cross the proposed ownership boundary:

| FK | Relay-owned side | `cadre-api`-owned side |
|---|---|---|
| `Session.machineId → Machine` (`:70`) | `Session` | `Machine` identity |
| `Session.projectId → WorkspaceProject` (`:72`) | `Session` | `WorkspaceProject` |
| `Session.checkoutId → ProjectCheckout` (`:74`) | `Session` | `ProjectCheckout` |
| `SessionArchive.workspaceId → Workspace` (`:216`) | `SessionArchive` | `Workspace` |

Codex framed this as unmaintainable, which **overstates it**: the two services share one database, so Postgres keeps enforcing these constraints regardless of which service reads which table. Ownership governs *reads and writes*, not constraint enforcement.

What is real is the **DDL coupling** — the constraint graph spans the ownership line, so a migration on either side can break the other:

- Each constraint's DDL is owned by the service owning the table that **declares** it; the four above stay with the relay.
- The two `onDelete: Cascade` relations (`ArchiveChunk`, `ArchiveKeyWrap` → `SessionArchive`) are wholly relay-internal and unaffected.
- Deleting a `cadre-api`-owned row that a relay-owned row references must be **tombstone-then-reap**, not a hard delete, since `cadre-api` cannot see the referencing rows. This rides the §4.3 lifecycle stream.
- This inventory is a prerequisite for spec 3, not a discovery to be made during it.

### 10.1.2 What the full sweep found (2026-08-15)

Measured against `prisma/schema.prisma` **and** `pg_constraint` on a live database. The schema file and the database agree on all 23 FKs; the only divergence is an unapplied migration on relay-owned columns, with no boundary impact.

**1. Five references cross the line with no foreign key at all.** `KeyGrant.machineId`, `KeyGrant.granteeUserId`, `KeyGrant.granteeDeviceId`, `SessionArchive.ownerUserId`, `SessionArchive.machineId` are plain columns — indexed, and part of `KeyGrant`'s composite primary key, but carrying no `@relation` and therefore no constraint. (Contrast `Machine.ownerUserId`, which does.)

So once `cadre-api` owns `User`/`Device`/`Machine`, it can hard-delete a row these still reference and **Postgres will not object**. An archive key wrapped to a deleted device is unreadable ciphertext — data loss with no error at the moment it is caused. §4.3's tombstone-then-reap lifecycle therefore cannot be scoped to the four FKs; it has to cover the unenforced references too, which is precisely the set no tool will remind anyone about.

**2. The two `ON DELETE SET NULL` FKs are more dangerous than the `RESTRICT` pair.** §10.1.1 reasoned about deletes that *fail*. Deleting a `WorkspaceProject` or `ProjectCheckout` **succeeds** and silently nulls columns on `Session`, a relay-owned table. The writer generation cannot catch it, because the writer in that moment is the constraint machinery rather than either service.

**3. `Machine` must be split before the write flip.** A per-table writer generation cannot express two owners of one row, and `Machine` is exactly that: identity (`publicKey`, `name`, `ownerUserId`, `workspaceId`) belongs to `cadre-api`, while the F1 lease columns (`fenceEpoch`, `fenceWriterId`, conflict counters) must stay with the relay per §5. Worse, deleting the shared row resets `fenceEpoch` to its default — reopening the ABA case the fence exists to close. Splitting `Machine` into an identity table and a `MachineFence` table is a **prerequisite** of the transfer, not a tidy-up after it.

**4. `api` DDL must not reference `public`.** Verified: a Prisma reset drops a cross-schema foreign key from `api` into `public` **silently**, reporting nothing — worse than dropping a table, which at least announces itself. The `api` schema insulates Prisma from drift (confirmed: `migrate status`, `migrate dev` and `migrate diff` all report clean with an `api` schema present), but that insulation is one-directional.

### 10.1.3 The migration tool is goose — ratified 2026-08-18 (#155)

**Decision: goose. No atlas comparison will be scheduled.** This section is the record; before it, the choice existed only as the word "Goose" in §10.1 point 4 and a `require` line, which is a decision made by nobody.

`github.com/pressly/goose/v3` is the migration runner for `services/api`, embedded in the binary and applied before it listens (`services/api/migrations/embed.go`, `internal/db.Migrate`).

**What was on the table, and why it was not taken.** The alternative named when this was filed was [atlas](https://atlasgo.io/); the wider field (golang-migrate, dbmate, tern) was never surveyed either. Comparing them was **declined deliberately, not overlooked**. The original framing was "low cost to revisit now, high cost after the first migration lands", and that window shut long ago: there are six migrations, goose's `-- +goose` pragmas are in every one of them, its version table is the deployed record of what has run, and it sets the module's language floor. The cost of comparing has been rising monotonically ever since, and against it sits no defect — nothing has gone wrong with goose. A comparison no observed problem is asking for, priced at converting six migrations plus the embed and version-table wiring, is a comparison worth not doing. That reasoning is the decision; a future reader who disagrees with it should reopen it on new evidence, not on the absence of a survey.

**The Go 1.25.7 floor is an accepted cost of the dependency, not an accident.** `services/api/go.mod` would otherwise floor around 1.21 — the code there is stdlib plus a driver — and it floors at 1.25.7 because `pressly/goose/v3` declares that in its own `go.mod`. `.github/workflows/ci.yml` pins 1.26 to satisfy it and `packages/protocol/go`'s 1.21 at once. Both places explain the floor; after this ratification they are recording a **price that was paid on purpose**, not defending a surprise. The bill is: self-hosters building from source need a Go newer than the code needs, and the floor moves whenever goose's does. *(Update 2026-09-25, #773: it did — goose v3.28.0 declares `go 1.26.0`, and `services/api/go.mod` now floors there.)*

**What ratification does not settle.** The two rules the migration set enforces on itself (append-only, and qualify `public."Name"` when you mean `public`) are properties of *these* migrations, tested in `internal/db/migrate_test.go` and `internal/dbtest/baseline_test.go`. They would survive a change of tool, and neither is an argument for goose.

### 10.2 Monorepo integration

Verified 2026-08-14: Go 1.26.4 windows/amd64 is installed. The root scripts are `pnpm -r build`, `pnpm -r --workspace-concurrency=1 test`, and `pnpm -r typecheck`, and `pnpm-workspace.yaml` globs `packages/*`.

A Go package participates by carrying a thin `package.json` that shells out:

```json
{ "name": "@cadre/api", "private": true,
  "scripts": { "build": "go build ./...", "test": "go test ./...", "typecheck": "go vet ./..." } }
```

`pnpm -r build`, `test`, and `typecheck` then cover the Go service with **no change to CI or the root scripts**. Go's own module files (`go.mod`, `go.sum`) live alongside it; pnpm ignores them.

## 11. Failure modes

| Failure | Behavior |
|---|---|
| `cadre-api` down | Existing sockets **and new room joins keep working** — claims are in the token, liveness is in Redis. Only new logins and org edits fail. |
| Redis down | Relay falls back to in-memory presence (as it does today); `cadre-api` reports `online: unknown` rather than lying. |
| JWKS unreachable | Relay serves from cache; refuses only unknown-`kid` tokens. |
| Schema validation failure | 400 with the JSON Schema error path — an improvement on the relay's current silent zod strip. |
| Claims exceed budget | `"claims": "partial"`; relay falls back to a cached membership lookup (§4.2). |

## 12. Testing strategy

### 12.1 Are the existing relay tests usable as port vectors?

The suite is real: **427 passed / 3 skipped in 4.66s** on 2026-08-14 (`npx vitest run`), 8,641 LOC across 31 files against 8,202 LOC of source.

But every test in this repo is AI-written and no human has validated the features, and there is in-repo precedent for tests that pass without exercising the behavior they name. So the suite's value as a port contract was an **open empirical question**, and it was settled by mutation testing rather than by argument.

**Measured 2026-08-14.** Six single-site semantic mutations in code paths that are migrating, each run against its own test file, each reverted (`git status` clean afterward):

| # | Site | Mutation | Result |
|---|---|---|---|
| 1 | `auth.ts:56-57` | Drop the JWT `kind` guard — a token with absent/bogus `kind` is accepted as a **user** | **GREEN** |
| 2 | `app.ts:381` | `/auth/login` accepts any password | RED |
| 3 | `effective-role.ts:25` | Break most-specific-wins so workspace role beats project role | RED |
| 4 | `app.ts:1450` + `store.ts:1497` | Ignore `revokedAt` on the auth-key consume path | RED (both sites needed) |
| 5 | `app.ts:889` | `POST /workspaces/:id/members`: `canManage` → `canRead` — any member or viewer can add members | **GREEN** |
| 6 | `recovery.routes.ts:68` | Return another user's sealed guardian shares to any caller | RED |

**Score: 4 of 6 (67%).** The tests are real, not tautological: the four that caught mutations assert status codes and bodies and named the right behavior. `effective-role.test.ts` in particular is genuinely good — an explicit `canManage`/`canWrite`/`canRead` truth table.

**These are gaps in the tests, not defects in the shipped code.** `auth.ts:56-57` does guard `kind`, and `app.ts:889` does call `canManage`; the mutations show only that nothing would notice if they stopped. That distinction is the whole point for a port: an unverified invariant is one a reimplementation can drop silently.

**The shape of the two failures matters more than the score, and both are authorization-tier holes.** The suite tests *authentication* thoroughly (401 on absent/bad bearer) and tests the role lattice thoroughly *in isolation*, while largely failing to test the **wiring between them** — whether each route calls the right predicate. Almost every route test performs its mutations *as the owner*, so the guard is satisfied and its strictness is never observed. Mutation 1 survived 94 tests across eight files; mutation 5 survived 82.

Two consequences for this migration:

1. **Hole #1 compounds §4.2.** The untested `kind` guard is precisely the code that claims-in-token depends on. Embedding membership in the token widens the blast radius of a token-shape confusion bug from "wrong principal kind" to "wrong principal kind carrying forged authority", and the existing suite covers token-shape confusion **not at all**. Hardening it is a prerequisite for spec 2, not a follow-up.
2. **Defense-in-depth masks single-site mutants.** Mutation 4 stayed GREEN at `app.ts:1450` alone because `InMemoryRelayStore.incrementAuthKeyUses` (`store.ts:1495-1500`) independently re-checks `revokedAt`/`expiresAt`/`maxUses`; the same duplication exists in `store-prisma.ts`. **A Go port that implements such a check in one place passes these tests while silently losing a layer.** Duplicated invariants must be inventoried before they are ported, not discovered afterward.

The distinction that keeps the suite useful: a blind test is worthless for "is this correct?" and still fine for "does Go do what TS did?" Port acceptance needs only the second. So surviving mutants become HTTP-level golden vectors — but 67% is **not** an acceptance gate for a security-sensitive rewrite, because this suite would certify a Go relay that accepts malformed-`kind` tokens as users and lets any member add members. Both would ship green.

### 12.1.1 Oracle hardening (gates spec 2)

Before the suite is used as the port oracle:

- Add negative cases for a hand-forged JWT with absent/wrong `kind` against `checkToken` and the bearer-principal readers.
- Add non-manager (member **and** viewer) attempts against `POST`/`PATCH`/`DELETE /workspaces/:id/members`.
- Audit `app.ts` for the same pattern — `canManage` guards no test exercises from below. Candidate sites: 814, 834, 936, 981, 1273, 1323, 1357, 1372.
- Inventory invariants enforced in more than one place (auth-key validity is one; assume others) so the Go port preserves the layering rather than collapsing it.

This work lands in TypeScript against the existing service, so it is verifiable immediately and independently valuable.

### 12.2 Layers

| Layer | Mechanism |
|---|---|
| Protocol equivalence | Conformance vectors executed by both TS and Go (§7.3) |
| Route equivalence | **Semantic** golden vectors from mutation-surviving relay tests (§12.2.1) |
| Go units | Table-driven handler tests; testcontainers Postgres |
| Fan-out topology | Load harness — **none exists today**; §2.4's figures are arithmetic, not measurement |
| Cross-service | Token issue-in-Go / verify-in-TS round trip; projection read-after-write |

A load harness is a prerequisite for claiming §8.2 fixed anything. Build it in spec 5.

### 12.2.1 Equivalence is semantic, not byte-identical

**Revised after review (§15, finding 16).** An earlier draft required "byte-identical response bodies and status codes." That gate is unachievable and, worse, misleading in both directions:

- Responses legitimately differ: JWTs, presigned URLs, timestamps, generated ids, header sets, and JSON key-omission choices are all nondeterministic or implementation-defined.
- **Replaying a mutating route twice against the same database is invalid** — the second implementation observes the first's side effects, so agreement proves nothing and disagreement may be an artefact.

The gate is therefore:

| Rule | |
|---|---|
| Each implementation runs against an **independently restored identical snapshot**, never sequentially against one database | Removes side-effect contamination |
| Clocks, ids, and randomness are injected and pinned where practical | Removes the easy nondeterminism |
| Comparison is on a **normalized semantic contract** — status class, error code, and a field-by-field projection with volatile fields masked | Not raw bytes |
| Mutations are verified through **resulting database state and emitted events**, not response bodies | A route's real output is its state change |

Documented intentional differences (error-envelope shape, and the 400-vs-silent-strip change in §11) are declared per route rather than discovered as failures.

## 13. Rejected alternatives

| Rejected | Why |
|---|---|
| Neutral IDL (protobuf/TypeSpec) as source of truth | §2.2: 97% additive churn at 32 commits/30d. Correct only for a stable protocol. Revisit if churn stops. |
| Rust instead of Go | `2026-08-06-rust-engine-port-evaluation.md` §1.2 found Rust's advantage over Go reduces to runtime weight once a standalone process is mandated. Weight does not matter for a server. Go's concurrency model does (§9). |
| Shared org tables between services | Two migration owners on one schema. §4.6 rejects it; §10.1's ownership transfer achieves the same pragmatism without the permanent coupling. |
| Service-to-service HTTP for authorization | Puts a network hop on room join and makes the connection plane depend on `cadre-api` liveness. §5's projection bus instead. |
| `cadre-api` owning new bounded contexts only | Leaves the org model in the relay, which is the opposite of the stated goal and of §4.6's own shrink trajectory. |
| Go relay before the wire/fan-out fix | Ports the O(users) broadcast into a new language with no reference implementation to diff against (§8.2). |
| atlas (or another runner) instead of goose | §10.1.3, ratified 2026-08-18 (#155). Rejected on cost and absence of a defect rather than on a feature comparison — the comparison was declined, and the decision says so. Its known price is the Go 1.25.7 floor. |

## 14. Open risks

1. **No load harness.** Every fan-out figure in §2.4 is arithmetic from code reading. The 10k-user claim is unvalidated in both directions.
2. **`z.preprocess` is a permanent hand-port.** Two sites, and `stateFromLegacyClass` must be reimplemented verbatim in Go or legacy sessions become un-awakenable. Covered by vectors, not by the schema.
3. **The archive split is impure** (§6). Two services touch archive concerns; the seam is fence state.
4. **Claims staleness within the TTL window.** Mitigated by §4.3 but not eliminated.
5. **Wire migration touches five packages.** Spec 5 is the highest-blast-radius change in the sequence, and the only one that must land in client, daemon, and relay together.
6. **Two runtimes to operate.** Self-hosters gain a second binary; §3.2 keeps it to one origin but not one process.
7. **The emitted artifact can lie in three new ways** — inverted strip semantics, unstable `$ref` anchoring, and contradicted `preprocess` (§7.5). All three are now fenced (§7.3), but the class of failure is "the schema looks complete and is wrong", which is exactly the failure this design is trying to avoid in the first place.
8. **`~emersion/go-jsonschema` is unverified.** The generator choice rests on search summaries, not on reading the tool. Gates spec 1 (§7.6).
9. **Duplicated invariants may collapse in the port.** §12.1 measured one case where the same rule is enforced in both the route and the store, such that removing either alone keeps the tests green. A Go rewrite naturally implements each rule once. The layering is therefore invisible to the oracle and must be inventoried by reading, not by testing.
10. **The port oracle is 67% effective and blind exactly where it matters** — authorization wiring. §12.1.1 raises it, but "the tests pass" will remain a weaker claim in this migration than it normally is.

## 15. Review triage

An independent adversarial review (Codex `gpt-5.6-sol`, 2026-08-14) returned 17 findings against the nine decisions in an earlier draft. Every one is recorded with its disposition, because a finding dropped without explanation is indistinguishable from a missed bug.

| # | Severity | Finding | Disposition |
|---|---|---|---|
| 1 | Critical | Machine tokens are unrestricted bearer principals | **Confirmed.** Separate `aud`, disjoint claim schema, product routes reject by default — §4.1. Corroborated by §12.1's untested `kind` guard. |
| 2 | Critical | `role.changed` pub/sub does not revoke a signed token | **Confirmed — the most serious defect.** Replaced with a durable authorization epoch + outbox stream + relay floor — §4.3. |
| 3 | Critical | Claims insufficient to compute effective role (no machine→workspace binding) | **Confirmed.** Claims now carry the *resolved* per-machine role — §4.2. This invalidated the original claim design. |
| 4 | Critical | Writer fence not a linearizable cross-node primitive | **Partially rejected.** The premise (epoch in Redis) misreads today's code: `claimMachineFence` is already a Postgres `$transaction`. The ambiguity was mine, so the requirement is now explicit — §5. |
| 5 | Critical | Archive settings can stay stale forever | **Confirmed.** Versioned, outbox-published, fail-closed, readiness barrier — §5. |
| 6 | High | Machine lifecycle split from operations depending on it | **Confirmed.** The epoch covers ownership transfer, moves, deletion, suspension — §4.3; tombstone-then-reap — §10.1.1. |
| 7 | High | Partial-claim fallback has no safe cache semantics | **Confirmed.** Exact-`asnap` hit required, fail closed, off-hot-path hydration — §4.2. |
| 8 | High | Machine JWTs discard proof-of-possession | **Confirmed as real, rejected as in-scope.** Pre-existing (true today at 3600s); the TTL drop improves it 12× and the fence bounds the damage. `cnf` binding deferred — §4.1. **Closed since, by issue #153**: `cnf.jkt` plus a nonce challenge at socket open. |
| 9 | High | JWKS rotation and algorithm transition underspecified | **Confirmed.** Required `kid`, refresh-once, pinned `iss`/`aud`/`alg`/`use`, overlap window, separate bounded verifier paths — §4.1. |
| 10 | High | Liveness permits stale writers and false state | **Confirmed.** Epoch-guarded writes, multi-miss expiry, durable offline record — §5. |
| 11 | High | Presigned S3 operations escape the writer fence | **Half confirmed, half rejected.** `objectKey` is server-generated (`routes.ts:431`), so no confused deputy. But keys carry no fence epoch, so a fenced writer can overwrite — **a live bug**, now §6.1. |
| 12 | High | Rolling single-window cutover has two writers and no rollback | **Confirmed.** Database-enforced writer generation, drain, deferred model deletion, reverse handoff — §10.1. |
| 13 | High | Token issuance ordered before its authorization inputs | **Confirmed — a real sequencing bug.** Split into 2a (verifier first), 2b (issuance, no claims), 3b (claims after the org model) — §10. |
| 14 | High | Path routing cannot make the wire change client-compatible | **Confirmed.** "Clients do not change" was overbroad; spec 5 is now an explicit dual-stack versioned protocol migration — §3.2, §8.3. |
| 15 | Medium | Token construction is not an atomic snapshot | **Confirmed.** Single repeatable-read transaction; budget measured on the encoded JWT — §4.2. |
| 16 | Medium | Byte-identical replay is invalid | **Confirmed.** Replaced with semantic equivalence on independent snapshots, verified through state and events — §12.2.1. |
| 17 | Medium | Table-group ownership ignores cross-group invariants | **Confirmed, framing rejected.** Postgres keeps enforcing the FKs since it is one database; the real issue is DDL coupling. Four crossing FKs enumerated — §10.1.1. |

**Score: 14 confirmed outright, 3 partially rejected on verified grounds (4, 11, 17), 1 confirmed but deferred (8). Zero rejected as wrong.**

Two findings (3 and 13) invalidated the central mechanism and its ordering respectively, which is the return on the review. Finding 11 surfaced a live bug in shipped code that no one was looking for.

**Findings 3, 7 and 15 outlived the mechanism they were filed against (#154, 2026-08-18).** All three concern resolved authorization claims — how to compute them (3), how to snapshot them atomically (15), how to fall back when they do not fit (7) — and §4.2 withdrew the claims. It would be convenient to retire all three, and it would be wrong: **each transposes onto the snapshot store that replaced them.**

- **7 is promoted.** Its fallback rule — exact hit, fail closed on a miss, a miss never indistinguishable from "this user has no memberships", hydration off the hot path — *is* the design now, not a degraded path. A rule guarding an edge case can be subtly wrong for a long time before anyone notices; the same rule guarding every authorization cannot.
- **15 is transposed.** Read "token" as "snapshot": a snapshot assembled from independent reads can publish a role combination that never existed. The single-transaction requirement moves from token construction to hydration and is not weakened by the move.
- **3 is unresolved rather than answered.** The machine→workspace binding still has to be applied by *somebody*; withdrawing the claims decided that it is not the token, not that the lattice got simpler. Whether the snapshot holds resolved roles or raw memberships is open question 1 in §4.2.

Findings 2 and 6 are unaffected — §4.3's epoch is rescoped, not withdrawn — and the outbox stream they produced is now also the leading candidate for invalidating the snapshot (§4.2.1).
