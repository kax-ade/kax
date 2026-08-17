# Cross-cutting HTTP behaviour: TypeScript relay vs the Go services

**Date:** 2026-08-16
**Prerequisite for:** [`2026-08-16-delete-the-typescript-relay.md`](../specs/2026-08-16-delete-the-typescript-relay.md)
§5 step 1 — *"Inventory cross-cutting HTTP behaviour (§2.7) … Gates everything: it is the
definition of done for steps 2–3."*

**Scope.** Everything that happens to an HTTP request in `packages/relay` *outside* a route
handler, and its counterpart (or absence) in `services/api`. A route-by-route port can
reproduce all 40 handlers exactly and still change every item below.

**Sources.** Read at HEAD of the `go-backend` worktree: `packages/relay/src/{app,app-helpers,auth,logging,server,health}.ts`,
`packages/relay/src/archive/routes.ts`, `services/api/internal/{auth,server,relay}/`,
`services/api/cmd/{cadre-api,cadre-relay}/main.go`, plus the installed framework sources
(`fastify@5.11.2`, `@fastify/rate-limit@10.3.0`) for the framework-default behaviours the relay
never writes down.

**Two premises in the task statement that the code contradicts.** Both are recorded here rather
than worked around, because plans built on them will be wrong:

1. *"the Go side uses JSON Schema emitted from zod."* It does not. The artifact exists
   (`packages/protocol/schema/generated/protocol.schema.json`, emitted by
   `packages/protocol/schema/emit.ts:26`) and a Go conformance runner validates the shared vector
   corpus against it (`packages/protocol/go/conformance_test.go:24`) — but that runner is **its own
   Go module** (`packages/protocol/go/go.mod:1`, module
   `github.com/AlayaCapybara/gear-cadre/packages/protocol/go`)
   and `services/api/go.mod:33-39` does not depend on it. Nothing in `cadre-api` or `cadre-relay`
   reads the artifact at runtime or at test time. Every Go request schema is **hand-transcribed from
   the zod source** (e.g. `services/api/internal/server/accounts_writes.go:317` transcribing zod 3's
   `emailRegex` character for character). See §5.
2. *"the relay's 1 MiB frame ceiling"* is not the relay's HTTP body limit. `MAX_RELAY_SOCKET_MESSAGE_BYTES`
   (`packages/protocol/src/relay.ts:246`) bounds **socket.io / raw-WS messages**, and socket.io is
   attached to the raw `http.Server` (`packages/relay/src/server.ts:229`), so those bytes never pass
   through Fastify's body parser. The HTTP body limit is a separate, unconfigured Fastify default
   that happens to be the same number. See §4.

---

## 0. What is being compared

| | TypeScript | Go |
|---|---|---|
| HTTP framework | Fastify 5.11.2 (`packages/relay/src/app.ts:282`) | `net/http` + `http.ServeMux`, Go 1.22 method patterns |
| Binaries | one (`cadre-relay`, `packages/relay/src/server.ts`) | two (`cmd/cadre-api`, `cmd/cadre-relay`) |
| HTTP routes today | 74 string-literal registrations | 34 of those 74, plus `/.well-known/jwks.json` and `/relay/v1` |
| Routes still to port | — | **40** (spec §3 table) |

The 40 split by destination per spec §3: 31 to `cadre-api` (`/workspaces/*`, `/projects/*`,
`/checkouts/*`, `/invites/*`, `/enroll/*`, `/users`, `/org`, device authorization), 9 to
`cadre-relay` (`/machines/*` ×8, `/ice-servers`).

---

## 1. Authentication middleware

### 1.1 Where the bearer token is read

| | TypeScript | Go | Gap |
|---|---|---|---|
| Location | **No middleware.** Every handler calls `readBearerPrincipal` / `readUserPrincipal` as its first statement (`app-helpers.ts:10`, `:24`); e.g. `app.ts:817`, `app.ts:1594` | Real middleware: `auth.RequireUserFrom` wraps each route at registration (`internal/auth/middleware.go:64`; mounted at `internal/server/recovery.go:90`, `internal/server/accounts_writes.go:165`, `internal/relay/archive_routes.go:238`) | Structural. A ported route that forgets its guard is a **404-or-open** route in TS and a compile-visible omission in Go. Go is stricter. |
| Header prefix | `header.startsWith("Bearer ")`, case-sensitive (`app-helpers.ts:12`) | `strings.HasPrefix(header, "Bearer ")`, case-sensitive by deliberate decision (`internal/auth/middleware.go:18` and its comment) | MATCHES |
| Trimming | `.trim()` then reject empty (`app-helpers.ts:16-19`) | `strings.TrimSpace` then reject empty (`internal/auth/middleware.go:105-108`) | MATCHES |
| Signature algorithms | HS256 **and** EdDSA, dispatched on the header's `alg` (`auth.ts:245-255`) | EdDSA only; `alg != "EdDSA"` is an immediate rejection (`internal/auth/verify.go:181-188`) | **DIFFERS — see §1.3, item "HS256"** |

### 1.2 Per-failure status and body

`readBearerPrincipal` returns `null` for every failure and the handler answers
`sendUnauthorized` → `401 {"error":"unauthorized"}` (`app-helpers.ts:4-8`).
`writeUnauthorized` → `401 {"error":"unauthorized"}` (`internal/auth/middleware.go:117-122`,
body written at `:129`). Bodies are byte-identical.

| Failure | TypeScript | Go | Verdict |
|---|---|---|---|
| Missing `Authorization` | `401 {"error":"unauthorized"}` (`app-helpers.ts:12` → `:7`) | `401 {"error":"unauthorized"}`, short-circuited before verification (`middleware.go:66-71`) | MATCHES |
| Malformed token (not 3 segments, bad base64) | `decodeProtectedHeader` throws → `catch` → null → 401 (`auth.ts:245`, `:232`) | `401`; explicit segment count and canonical-base64url checks (`verify.go:168-176`, `:424-433`) | MATCHES on the wire. Go additionally rejects **non-canonical** base64url that Go's own decoder would accept (`verify.go:429`); jose is stricter than Go's decoder by default, so this is parity work, not a divergence. |
| Expired token | jose throws → 401 (`auth.ts:249`/`:277`) | `401`, `exp <= now`, zero clock tolerance to match jose (`verify.go:338-359`) | MATCHES |
| **`exp` absent** | **Accepted.** Neither `jwtVerify` call passes `requiredClaims`, so a token with no `exp` verifies (`auth.ts:249`, `:277-281`) | **401.** `exp` is mandatory (`verify.go:339-349`) | DIFFERS (Go stricter, deliberately — comment at `verify.go:341`). Unreachable for tokens either service mints. |
| Wrong audience | **Depends on the path.** EdDSA: 401, checked twice (`auth.ts:280` library pin, `:292-295` kind-keyed pair). **HS256: not checked at all** — `issueToken` sets no `aud` (`auth.ts:199-204`) and `jwtVerify` at `:249` passes no `audience` | `401`, kind-keyed pair, present-mine + absent-theirs (`verify.go:291-316`) | DIFFERS on HS256 only; see §1.3 |
| Wrong issuer | EdDSA: 401 (`auth.ts:279`). HS256: no `iss` is set or checked | `401` (`verify.go:238-240`) | Same shape as audience |
| Wrong `kind` (machine on a user route) | Per-handler. `readUserPrincipal` returns null → 401 (`app-helpers.ts:26`). **Seven routes deliberately accept a machine token** — see §1.4 | `401` from the gate, same body as an invalid token, **on every guarded route with no exception** (`middleware.go:85-91`) | **DIFFERS — §1.4 is the highest-risk item in this document** |
| `kind` neither user nor machine | 401 (`auth.ts:212`) | 401 (`verify.go:248-254`), exact match, no case folding | MATCHES |
| Unknown `kid` | EdDSA: jose refetches the JWKS once (cooldown 30 s), then throws → 401 (`auth.ts:127-149`). HS256 ignores `kid` | `401`; static in-process key set, **no refetch, no cooldown, no cache** (`internal/auth/keys.go:20-22`, lookup at `verify.go:212-215`) | DIFFERS operationally: the Go relay reads its key set from a **file named by `CADRE_API_JWKS_FILE`** at boot (`internal/relay/config.go:244-256`), so a signing-key rotation requires restarting `cadre-relay`; the TS relay picks it up within the JWKS cooldown. |
| `kid` absent | 401 (`auth.ts:262`) | 401 (`verify.go:197-211`) | MATCHES |
| `sub` empty string | **Accepted** — `typeof payload.sub === "string"` only (`auth.ts:211`) | `401` (`verify.go:241-247`) | DIFFERS (Go stricter, deliberate). |
| `crit` header | jose rejects unrecognised `crit` | 401 on **presence** of `crit` in any form (`verify.go:189-196`) | MATCHES in effect |
| `aze` below floor | 401 (`auth.ts:227` → `:232`) | 401 (`verify.go:277-279`) | MATCHES |
| `aze` absent while a floor exists | 401 (`auth.ts:227`) | 401 (`verify.go:274-276`) | MATCHES |
| `aze` malformed (fraction, quoted, out of 2^53 range) | Treated as absent (`auth.ts:217`), so it fails any floor | Treated as absent (`verify.go:403-416`), same reasoning quoted in the comment | MATCHES |
| **Floor store unreadable** | `floorFor` throws → `catch` → null → **`401 {"error":"unauthorized"}`** (`auth.ts:218`, `:232`) | **`503 {"error":"service unavailable"}`** via `ErrFloorUnavailable` (`middleware.go:75-80`, raised at `verify.go:262-269`) | **DIFFERS. See "Must fix" #4.** |
| Floor value not a safe integer | 401, fail closed (`auth.ts:223`) | N/A — `int64` from Postgres, no wire decode | Equivalent |

### 1.3 HS256

The relay **mints** HS256 (`auth.ts:198-205`) and accepts it by default (`auth.ts:176`,
`acceptHs256 ?? true`). `cadre-api` and `cadre-relay` reject it unconditionally
(`verify.go:181-188`; the comment at `:184` says so explicitly, and no symmetric primitive is
linked into that package).

Consequence during the port: a token obtained from a relay-served `POST /auth/verify` or
`POST /auth/login` is an HS256 token and is **401 at every Go route**. Both services currently
register those paths (relay `app.ts:774`/`:467`; Go `internal/server/accounts.go:138`,
`accounts_writes.go:184`), so which token a client holds is decided by the gateway, not by the
client. The prefix-routing table in spec §3 sends `/auth/*` to `cadre-api`, which resolves it —
but only once that routing is in force. Verdict: **DIFFERS; sequencing-critical.**

### 1.4 The seven routes that accept a machine token

`readBearerPrincipal` (not `readUserPrincipal`) admits **both** kinds. These handlers then either
accept a machine principal outright or branch on it:

| Route | TS site | Machine principal is | In the 40 to port? |
|---|---|---|---|
| `GET /machines` | `app.ts:1594-1613` | accepted; collapses the list to itself (`:1604-1606`) | yes → `cadre-relay` |
| `GET /machines/:id/sessions` | `app.ts:1615-1630` | accepted for its own id (`:1625`) | yes → `cadre-relay` |
| `GET /machines/:id/owner` | `app.ts:1663-1676` | accepted for its own id (`:1669`) | yes → `cadre-relay` |
| `GET /machines/:id/fence` | `app.ts:1685-1697` | accepted for its own id (`:1691`) | yes → `cadre-relay` |
| `GET /machines/:id/shares` | `app.ts:1743-1752` | accepted for its own id (`:1748`) | yes → `cadre-relay` |
| `GET /users` | `app.ts:1699-1707` | accepted; returns the whole directory (spec §9) | yes → `cadre-api` |
| `GET /ice-servers` | `app.ts:1709-1721` | accepted; TURN credential is keyed on `principal.id` (`:1717`) | yes → `cadre-relay` |

`GET /machines/:id/keys` (`app.ts:1632-1642`) and `POST /machines/:id/shares` (`app.ts:1723`)
use `readBearerPrincipal` but then require `kind === "user"`, so those two match Go.

`auth.RequireUser` has **no variant that admits a machine** — the doc comment at
`middleware.go:45-56` states that as a design property ("there is no middleware in this package
that omits it"). Porting these seven behind the existing gate breaks them. Verdict:
**DIFFERS — MISSING IN GO: a machine-admitting gate.**

Measured client impact (`packages/daemon/src/forwarder.ts` holds a **machine** token —
`authenticate()` at `:169-187` signs with the machine key and `POST /auth/verify` returns
`kind: "machine"`):

- `GET /machines/:id/owner` — `forwarder.ts:195`; a non-OK response **throws** at `:198`, so the
  daemon's `start()` fails and the uplink never connects.
- `GET /machines/:id/shares` — `forwarder.ts:405`; a non-OK response returns `null` at `:409`,
  commented *"older relay: sharing simply stays off"*. **Silent.** Every share and key grant
  stops being published.
- `GET /ice-servers` — `forwarder.ts:565`; on 401 it re-authenticates once and retries
  (`:570`), gets 401 again, returns `[]` at `:571`. **Silent.** WebRTC falls back to host
  candidates only, i.e. P2P quietly stops working outside a LAN.

---

## 2. Rate limiting

| | TypeScript | Go |
|---|---|---|
| Plugin | `@fastify/rate-limit` 10.3.0, `app.register(rateLimit, { max: 100, timeWindow: "1 minute" })` (`app.ts:360`) | **none** |
| Hook | `onRequest` (plugin default, `@fastify/rate-limit/index.js:10`) — i.e. **before** any handler, therefore before authentication | — |
| Key | `req.ip` (`@fastify/rate-limit/index.js:29`), which is `X-Forwarded-For`-derived when `trustProxy` is set (`app.ts:294`, config at `packages/relay/src/config.ts:352-382`) | — |
| Store | in-process `LocalStore` — **per relay process**, not shared through Redis | — |
| Response on exceed | throw with `statusCode: 429` (`index.js:320`, `:33`) → Fastify's fallback serializer → `429 {"statusCode":429,"error":"Too Many Requests","message":"Rate limit exceeded, retry in 1 minute"}` plus `retry-after`, `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-reset` (`index.js:313-318`) | — |
| Per-route override | exactly one: `GET /health` is `config: { rateLimit: false }` (`app.ts:427`), pinned by `health.test.ts:297` | `/health` is not limited because nothing is |

**Verdict: MISSING IN GO — plainly and completely.** There is no rate limiting anywhere in
`services/api`; the only three matches for the phrase are comments saying so
(`internal/relay/health.go:122` — *"The route is unauthenticated and is not rate limited"*;
`internal/password/password.go:116` — *"Caddy's rate limiting is deployment configuration"*).
The deployed `deploy/caddy/Caddyfile` contains no `rate_limit` directive either.

Two consequences the port must decide on rather than inherit:

- **Removal of the limit is silent.** Nothing fails; the ceiling just disappears. The unauthenticated
  surface that loses protection includes `POST /auth/login` (argon2 — bounded only by
  `password.MaxConcurrentHashes`, `internal/server/accounts_writes.go` preamble §1),
  `POST /auth/register`, `POST /auth/challenge` and `POST /auth/device/poll`.
- **The one compensating control Go has is not equivalent.** `challenge.ErrTooManyPending` answers
  `503 {"error":"service unavailable"}` (`internal/server/accounts.go:227-230`) — a *capacity* bound
  on one in-memory map, not a per-caller rate. The relay has no 503 there at all
  (`app.ts:765-772`), which is itself a new status code on a ported route.

---

## 3. CORS

| | TypeScript | Go | Verdict |
|---|---|---|---|
| Plugin / headers | **none.** No `@fastify/cors` in `packages/relay/package.json:28-45`; no `Access-Control-*` header is written anywhere in `packages/relay/src` | **none.** `internal/server/server.go:76` states it: *"No middleware, no logging of request bodies, no CORS"* | MATCHES |
| Preflight `OPTIONS` | no route matches → Fastify 404 `{"message":"Route OPTIONS:/x not found","error":"Not Found","statusCode":404}` (`fastify/lib/four-oh-four.js:57-62`) | no method pattern matches → `http.ServeMux` **405** with `Allow` (method-qualified patterns, `internal/server/recovery.go:75-77`) | DIFFERS — see §10.1 |
| socket.io | `RELAY_SOCKET_OPTIONS` (`packages/relay/src/live.ts:32-35`) sets no `cors` option, so engine.io's default (no CORS headers) applies | Go relay upgrades with `InsecureSkipVerify: true` and performs **no Origin check** (`internal/relay/server.go:226`), matching the TS ingress by explicit argument (`:216-224`) | MATCHES |

Both services are same-origin-only behind Caddy (`deploy/caddy/Caddyfile`, single
`reverse_proxy relay:8787`). The desktop client is Tauri, not a browser origin.

---

## 4. Body limits

| | TypeScript | Go |
|---|---|---|
| Global HTTP limit | Fastify default `bodyLimit: 1048576` (`fastify/lib/config-validator.js:1265`). **Not configured** — `Fastify({...})` at `app.ts:282-295` does not set it | none; each group sets its own |
| Per-route override | none | `cadre-api` writes: `maxWriteBody = 1 << 20` (`internal/server/recovery_writes.go:127`), applied in `decodeBody` (`:598-604`) and in `notServedHere`'s drain (`recovery.go:186-189`). **Archive plane: `maxArchiveBodyBytes = 64 * 1024`** (`internal/relay/archive_routes.go:1099`), applied at `:1111` |
| Status on exceed | `413 {"statusCode":413,"code":"FST_ERR_CTP_BODY_TOO_LARGE","error":"Payload Too Large","message":"Request body is too large"}` (`fastify/lib/errors.js:105-110`) | **`400 {"error":"bad request"}`** — `internal/server/recovery_writes.go:602-604` → `errRouteBadRequest` → `writeBadRequest`; archive plane `archive_routes.go:1112-1115`. The divergence is recorded deliberately at `recovery_writes.go:114-116` |
| Reads with no limit | — | Every **read** route (`GET /auth/devices`, the seven recovery GETs) never touches the body; `net/http` does not buffer it |
| `Content-Length` mismatch | `400 FST_ERR_CTP_INVALID_CONTENT_LENGTH` (`fastify/lib/errors.js:116-121`) | `io.ReadAll` returns an error → 400 `bad request` | body text differs |

**Comparison with the 1 MiB frame ceiling.** `MAX_RELAY_SOCKET_MESSAGE_BYTES = 1024 * 1024`
(`packages/protocol/src/relay.ts:246`) is enforced by `maxHttpBufferSize` on socket.io
(`packages/relay/src/live.ts:34`), by `maxPayload` on the raw-WS ingress
(`packages/relay/src/live-ws.ts:160`), and by `SetReadLimit` in Go
(`internal/relay/server.go:232`, constant at `internal/relay/envelope.go:27`). It is numerically
equal to Fastify's HTTP default and **causally unrelated** to it: socket.io attaches to the raw
`http.Server` (`packages/relay/src/server.ts:229`), so a 1 MiB polling POST never reaches
Fastify's parser. `deploy/caddy/Caddyfile` deliberately sets no `request_body max_size`, and its
comment reasons about the socket ceiling — so on the HTTP path the effective ceiling today is the
un-stated Fastify default, and nothing in the repository asserts it.

**Verdict: DIFFERS.** The archive plane is **16× stricter in Go** (64 KiB vs 1 MiB) and every
oversize body answers **400 instead of 413**.

---

## 5. Request validation and coercion

| | TypeScript | Go |
|---|---|---|
| Validator | zod, called **inside** each handler: `X.safeParse(request.body)` (e.g. `app.ts:430`, `:1409`; `archive/routes.ts:238`). **No Fastify JSON Schema** is attached to any route | hand-written per-type `valid()` methods over decoded structs/maps |
| Schema source | `packages/protocol/src/relay.ts` (104 `z.object`) | transcribed by hand from that file — `internal/server/recovery_writes.go:163-298`, `internal/server/accounts_writes.go:212-330` |
| Unknown properties | zod default **strip**; nothing in `relay.ts` is `.strict()` or `.passthrough()` (grep: zero hits) | `DisallowUnknownFields` deliberately **not** set (`internal/server/recovery_writes.go:608-610`); map decode ignores extras (`internal/relay/jsonmembers.go:37`) | MATCHES |
| Status on failure | `400 {"error":"bad request"}` (`app.ts:144`, sent at `:432` and 30 other sites) | `400 {"error":"bad request"}` (`recovery_writes.go:131`, `archive_routes.go:1113`) | MATCHES |
| **Field-name matching** | exact (JavaScript property lookup) | **case-insensitive** on `cadre-api`'s struct decodes (`recovery_writes.go:104-106` records it: `{"RecoveryPublicKey": …}` is accepted here, refused there). **Exact** on the archive plane and the WS protocol, which decode through `objectMembers` (`jsonmembers.go:9-30`) | **DIFFERS on `cadre-api`; MATCHES on `cadre-relay`.** See "Must fix" #5 |
| `null` vs absent for an optional | zod `.optional()` accepts `undefined`, **rejects `null`** | struct decode cannot tell them apart (`recovery_writes.go:97-101`, `jsonmembers.go:16-22`); `objectMembers`+`optionalString` **can** and rejects `null` (`jsonmembers.go:58-74`) | Same split |
| Duplicate keys | JavaScript keeps the **last** | `encoding/json` keeps the last for a set value, but a trailing `null` leaves a non-pointer field untouched (`recovery_writes.go:107-108`) | DIFFERS in one shape, recorded |
| Numbers | zod `.int()` accepts `2.0` and `2e0` | `jsonInt` (`recovery_writes.go:217-236`) and `nonNegativeIntValue` reproduce that; a bare Go `int` would not | MATCHES by construction |
| String length | zod `.min(n)` counts **UTF-16 code units** | `jsLength` reproduces it (`accounts_writes.go:227-241`); `len()` would have weakened the 8-character password floor | MATCHES by construction |
| `Content-Type` | Fastify parses only registered types; anything else is `415 {"statusCode":415,"code":"FST_ERR_CTP_INVALID_MEDIA_TYPE","error":"Unsupported Media Type","message":"Unsupported Media Type"}` (`fastify/lib/errors.js:111-115`). Empty JSON body → `400 FST_ERR_CTP_EMPTY_JSON_BODY`; invalid JSON → `400 FST_ERR_CTP_INVALID_JSON_BODY` (`:122-131`) | **not checked at all** (`recovery_writes.go:109-112` records it). Any content type is parsed as JSON | **DIFFERS — MISSING IN GO** |
| Empty body | Fastify: `undefined` body; schemas with required fields then 400 | `decodeBody` returns the zero value with no error (`recovery_writes.go:605-607`); `readArchiveBody` 400s unless `allowEmpty` (`archive_routes.go:1116-1122`) | Equivalent |
| Path params | Fastify `maxParamLength: 100` default (`config-validator.js:1265`); a longer param → 404 | `http.ServeMux` has **no length bound**; `{sessionId}` merely refuses `/` (`archive_routes.go:233-235`) | DIFFERS (Go looser) |

**On the JSON-Schema premise.** Because `services/api` validates by transcription rather than
against the emitted artifact, **every one of the 40 ported routes needs its zod schema
transcribed by hand**, and the transcription is only as good as the review that reads it. Three
transcription defects have already been caught this way and are documented in the Go source
(`recovery_writes.go:203-216` `2.0` rejected; `accounts_writes.go:227-241` byte-vs-code-unit
password length; `accounts_writes.go:296-316` `net/mail` accepting `a@localhost` where zod does
not). Assume more, and pin them with shared vectors rather than with reasoning.

---

## 6. Error translation

### 6.1 Handler-raised errors

Neither side has a general error-to-status mapper. Both write status and body explicitly:
`reply.code(n).send(CONST)` in TS, `writeJSON(w, n, …)` in Go. The error-body **constants** were
ported literally and match byte for byte — `{"error":"bad request"}`, `{"error":"unauthorized"}`,
`{"error":"forbidden"}`, `{"error":"not found"}`, `{"error":"recovery already provisioned"}`,
`{"error":"email already registered"}`, `{"error":"email not verified"}`,
`{"error":"device key in use"}`, `{"error":"invalid or expired token"}`
(`app.ts:144-159`, `app-helpers.ts:4` ↔ `recovery.go:551-566`, `recovery_writes.go:131-143`,
`accounts_writes.go:96-133`, `archive_routes.go:70-81`).

### 6.2 Uncaught errors

| | TypeScript | Go | Verdict |
|---|---|---|---|
| Custom handler | `app.setErrorHandler` (`app.ts:336-353`) handles exactly one case and re-sends everything else | none | — |
| Uncaught throw | Fastify fallback: `500 {"statusCode":500,"code":<err.code>,"error":"Internal Server Error","message":<err.message>}` (`fastify/lib/error-handler.js:92-97`). **`err.message` is echoed to the caller** | `500 {"error":"internal error"}`, fixed string (`recovery.go:559-566` and its comment) | **DIFFERS.** Go conceals; Fastify leaks the exception text (a Prisma error quotes its arguments). Go is better — but a client parsing `message` gets `undefined`. |
| 404 | `404 {"message":"Route GET:/x not found","error":"Not Found","statusCode":404}` (`four-oh-four.js:57-62`) | `404 page not found\n`, **`text/plain`** — `http.ServeMux`'s default | **DIFFERS.** Content type changes; there is no `error` field for `packages/client/src/relay/errors.ts:31` to read. |

### 6.3 Machine-readable `code` values

| Code | Status | TS site | Go site | Client that branches |
|---|---|---|---|---|
| `identity_fenced` | 409 | `archive/routes.ts:32` | `archive_routes.go:74`, `:1047` | `daemon/src/archive/archiver.ts:437`, `:487` → terminal, stops archiving |
| `lease_not_established` | 409 | `archive/routes.ts:33` | `archive_routes.go:75`, `:1049` | `archiver.ts:441`, `:491` → retry |
| `key_epoch_changed` | 409 | `archive/routes.ts:31` | `archive_routes.go:73`, `:624` | `archiver.ts:448` → re-seal |
| `chunk_already_confirmed` | 409 | `archive/routes.ts:34` | `archive_routes.go:76`, `:646` | `archiver.ts:454` → resync counters |
| `writer_generation_fenced` | 503 + `retry-after: 1` | `app.ts:348` | **none** | none (grep: only `app.ts` and its test) |

The four archive codes MATCH, status and string. `writer_generation_fenced` has no Go
counterpart and no client reader; it disappears with the fence at spec §5 step 9.

Two status codes exist on one side only for the same situation:
`notServedHere` → `501 {"error":"not served here","detail":…}` (`recovery.go:186-195`) has no TS
equivalent, and `503 {"error":"service unavailable"}` appears in Go for a floor read failure
(`middleware.go:79`) and for challenge-store saturation (`accounts.go:228`) where TS answers
401 and 200 respectively.

### 6.4 Response headers

| Header | TypeScript | Go |
|---|---|---|
| `content-type` | `application/json; charset=utf-8` (Fastify default) | `application/json; charset=utf-8` (`server.go:141`, `middleware.go:125`, `archive_routes.go:1090`) — except `internal/relay/health.go:390`, which sets bare `application/json` |
| `x-content-type-options` | **never set** | `nosniff` on every JSON write (`server.go:144`, `middleware.go:126`, `archive_routes.go:1091`) |
| `x-request-id` | on **every** reply (`app.ts:302-304`) | **never** |
| `cache-control` | never set | `no-store` on the relay health route (`health.go:392`); `public, max-age=300` on the JWKS (`server.go:107`) |
| `retry-after` | only on the 503 at `app.ts:347`; and by the limiter on 429 | never |
| `www-authenticate` | never | never, by explicit decision (`middleware.go:119-121`) |

---

## 7. Logging and request ids

| | TypeScript | Go | Verdict |
|---|---|---|---|
| Per-request log | Fastify's built-in pino: `incoming request` + `request completed` at `info`, with `reqId`, `req`, `res.statusCode`, `responseTime` | **none.** No HTTP middleware exists in either binary. `cadre-api` logs one startup line (`cmd/cadre-api/main.go:289`); `cadre-relay` logs a startup line plus `slog` events for handshake refusals (`internal/relay/server.go:482`), store failures (`:729`) and revocation drops (`:762`) | **MISSING IN GO** |
| Level | `RELAY_LOG_LEVEL`, default `info`, invalid values reported not obeyed (`logging.ts:101-107`, warned at `app.ts:297`) | fixed `slog.LevelInfo`, four hard-coded handler constructions (`cmd/cadre-relay/main.go:123`, `:145`, `:206`, `:264`) | DIFFERS |
| Correlation id | `genReqId: generateRequestId` (`app.ts:288`) — honours inbound `x-request-id` **only** if it matches `/^[A-Za-z0-9_.:-]{8,64}$/`, else a fresh uuid (`logging.ts:140-147`). `requestIdHeader: false` at `app.ts:287` is what prevents Fastify adopting the header unvalidated | none | **MISSING IN GO.** Desktop→relay correlation is lost; a user can no longer quote one string. |
| URL redaction | `sanitizeUrl` — path plus an **allowlist** of two query params (`grantMachineId`, `grantSessionId`), everything else `key=[redacted]` (`logging.ts:44-48`, `:114-127`). Exists because the relay **mails** `GET /auth/verify?token=…` (`app.ts:460`) | N/A (nothing logs a URL) | Moot today; becomes a live requirement the moment any Go request logging is added |
| Secret redaction | 15 field names × 5 path shapes = 75 pino `redact` paths (`logging.ts:56-89`), covering `authorization`, `password`, `token`, `refreshToken`, `authKey`, `boxedKey`, `sealedShare`, `ciphertext`, `credential`, … | N/A | Same |
| Header logging | serializer emits exactly `method`, `url`, `host`, `remoteAddress` and **drops headers entirely** (`logging.ts:174-188`) | N/A | Same |
| `/health` noise | `logLevel: "warn"` on the route (`app.ts:427`), so a 10 s healthcheck does not emit ~17k lines/day | N/A | Same |
| Error logs | `request.log.warn` for the writer-generation refusal (`app.ts:341`); Fastify logs every 5xx by default | rejection reasons go to `slog`, never to the body (`verify.go:153-155`, `middleware.go:115`) | Go's posture matches; the transport differs |

**Verdict: MISSING IN GO.** Deleting the relay deletes the only per-request log line and the only
correlation header in the system, together with a redaction fence written specifically because
this system handles passwords, JWTs, auth keys and sealed recovery shares.

---

## 8. Middleware order

### TypeScript, in execution order

1. `genReqId` — runs during request construction, before any hook (`app.ts:288` → `logging.ts:142`).
2. **routing** — Fastify matches the route first; a miss goes to the 404 context, which inherits
   root-level hooks.
3. `onRequest` hook 1: `x-request-id` response header (`app.ts:302-304`). Registered at line 302,
   i.e. **before** the limiter's plugin registration at line 360, so it runs first.
4. `onRequest` hook 2: **rate limit** (`app.ts:360`; the plugin's default hook is `onRequest`,
   `@fastify/rate-limit/index.js:10`). ⇒ **rate limiting precedes authentication.**
5. body parse + `bodyLimit` (413) + content-type check (415).
6. **handler** — and only here: `readBearerPrincipal` → `checkToken` → epoch floor, then
   `safeParse`, then authorization, then the store.
7. errors → `setErrorHandler` (`app.ts:336`) → `reply.send(error)` → Fastify `defaultErrorHandler`
   → `fallbackErrorHandler` (`fastify/lib/error-handler.js:33-44`, `:85`).

Ordering facts that matter and are easy to lose:

- The **limiter counts unauthenticated requests**, including ones that will 401. Moving it after
  auth would let an anonymous flood through.
- `GET /health`'s exemption is a **route config**, evaluated at step 4; it only works because the
  route is registered (line 427) after the plugin (line 360).
- Authentication happens **after** the body has been read and parsed. A 1 MiB body from an
  anonymous caller is buffered before the token is looked at.

### Go, in execution order

1. **routing** — `http.ServeMux`, method-qualified patterns.
2. **authentication** — `auth.RequireUserFrom` (`middleware.go:64`), the outermost wrapper on every
   guarded route. ⇒ **authentication is first**, there being no limiter.
   - Exception, deliberate: `requireStorage` wraps **outside** the auth gate on two archive routes
     (`archive_routes.go:271-279`), reproducing the relay's own check order and leaking the same
     one bit to an anonymous caller (comment at `:262-270`).
3. **body read + bound** — inside the handler (`decodeBody`, `readArchiveBody`).
4. **the generation gate**, for `cadre-api` writes: `Writer.Do` opens the transaction, and every
   parse/authorization/validation verdict is *returned from inside the callback* so that nothing
   observable happens before the gate (`recovery_writes.go:55-66`, applied at `:329-336`).
5. errors → an explicit `writeJSON` at each site; no fallback handler.

| Property | TypeScript | Go | Verdict |
|---|---|---|---|
| Rate limit before auth | yes | N/A (no limiter) | **MISSING IN GO** |
| Auth before body read | **no** — body is parsed first | yes for the guarded routes | DIFFERS. Go is better; not client-visible. |
| Auth before authorization | yes (both in-handler) | yes | MATCHES |
| Request id before everything | yes | N/A | MISSING IN GO |
| Wrong-method handling | 404 (Fastify returns 404 rather than 405 — `fastify/lib/handle-request.js:91`) | **405 + `Allow`** | DIFFERS |

---

## 9. Graceful shutdown

| | TypeScript | Go (`cadre-api`) | Go (`cadre-relay`) |
|---|---|---|---|
| Signal handling | **none.** `packages/relay/src/server.ts` contains no `process.on`, no `SIGTERM`/`SIGINT` handler, no `app.close()` — verified by grep over `packages/relay/src/**/*.ts` (only hit is an unrelated comment at `lifecycle-outbox.ts:1084`). The file ends at `await app.listen(...)` (`server.ts:297`) | `signal.NotifyContext(SIGINT, SIGTERM)`, installed **before** `Serve` so a signal during startup is honoured (`cmd/cadre-api/main.go:295-298`) | same (`cmd/cadre-relay/main.go:246-247`) |
| Drain | none — Node's default `SIGTERM` disposition terminates the process immediately, mid-request | `httpServer.Shutdown(ctx)`, grace **5 s** (`main.go:44`, `:312-315`) | `Shutdown(ctx)`, grace **3 s**, then `Close()` — because a hijacked WebSocket is never idle and `Shutdown` would otherwise block forever (`main.go:57`, `:250-258`) |
| In-flight requests | not completed | completed within the grace | completed within the grace; WebSockets are severed |
| Serve-error draining | N/A | the goroutine's error is drained so a shutdown cannot mask a real `Serve` failure (`main.go:317-321`) | same (`main.go:259-262`) |
| Server timeouts | Fastify defaults: `connectionTimeout: 0`, `requestTimeout: 0`, `keepAliveTimeout: 72000` (`fastify/lib/config-validator.js:1265`) — i.e. **no read/write/header deadline** | `ReadHeaderTimeout 5s`, `ReadTimeout 10s`, `WriteTimeout 10s`, `IdleTimeout 60s` (`main.go:256-259`) | `ReadHeaderTimeout 5s` **only**, deliberately — the other three would kill long-lived sockets (`main.go:172-179`) |
| Background work | archive GC `setInterval` with `.unref()` (`packages/relay/src/server.ts:292-293`); outbox poller (`:272`) — **neither is stopped on shutdown, because there is no shutdown path** | — | watchers run on the signal context and stop with it (`main.go:246-247`, `:263`) |
| Container | `CMD ["sh", "-c", "npx prisma migrate deploy && node dist/server.js"]` (`deploy/relay.Dockerfile`) — **`sh` is PID 1**, so `docker stop`'s SIGTERM goes to the shell, not to node, and node is killed by SIGKILL after the 10 s default timeout. No `STOPSIGNAL`, no `init:`, no `stop_grace_period` anywhere in `deploy/` | — | — |

**Verdict: MISSING IN THE TYPESCRIPT RELAY.** This is the reverse of every other item, and it is
directly load-bearing for spec §5 step 8 (*"Stop admission, drain connections and in-flight
requests, terminate the container, then confirm zero live writers before proceeding"*) and
step 9 (delete the fence).

The relay cannot drain. `docker stop` gives the wrapper shell a SIGTERM that node never sees;
node dies on SIGKILL up to 10 seconds later, mid-transaction. So "prove the TypeScript service
has stopped writing" **cannot be established by stopping it gracefully** — it has to be
established externally. Two mechanisms already in the repository can do it:

- `pg_stat_activity` — no session for the relay's database role, taken **after** the container is
  confirmed gone (`docker inspect -f '{{.State.Running}}'`), not after `docker stop` returns.
- The writer generation itself: bump it away from `cadre-relay` **before** the container stops, so
  that any straggling write is refused with `writer_generation_fenced` (`app.ts:345-348`) rather
  than committed. That inverts §5's ordering of steps 8 and 9 for the *bump*, while leaving the
  *deletion* of the fence where it is.

---

## 10. Other cross-cutting behaviour a handler-by-handler port would miss

### 10.1 Method mismatch: 404 vs 405

Fastify answers **404** for a request to an existing path with an unregistered method — a
deliberate framework decision (`fastify/lib/handle-request.js:91`, *"Return 404 instead of 405"*).
Go's method-qualified `ServeMux` patterns answer **405 with an `Allow` header**
(`internal/server/recovery.go:75-77`, and explicitly in `onlyGET`, `server.go:121-130`;
`internal/relay/health.go:379-383`).

Client impact: `packages/client/src/relay/errors.ts:17-22` maps 404 to *"The relay has no record
of it"* and has **no entry for 405**, so a 405 renders with no advice text at all.

### 10.2 Static file serving

`@fastify/static` is registered at `app.ts:1756-1760` (root `WEB_ROOT`, `index.html`) plus SPA
fallbacks for `/login`, `/register`, `/verify`, `/device` (`app.ts:1761-1763`), with an explicit
warning when the bundle is missing (`app.ts:1765-1769`). **Neither Go binary serves any static
file.** `resolveWebRoot` (`app.ts:134-142`) and the reasoning behind it have no counterpart.

Deleting the relay removes the browser UI and the `cadre login` device page unless the bundle is
served by Caddy or by a new Go handler. Spec §3's routing table does not mention `/`, `/login`,
`/register`, `/verify` or `/device`.

### 10.3 Both Go binaries serve `/health`, with different bodies

`cadre-api`: `{"status","checks":{…}}` with an all-`disabled` default (`internal/server/server.go:97`,
`internal/server/health.go`). `cadre-relay`: same envelope with `postgres`, `redis`, and
conditionally `outbox` and `visibility` (`internal/relay/health.go:378`). The relay's body is
`{"status","checks":{"postgres","redis"}}` plus a conditional `outbox`
(`packages/relay/src/server.ts:202-224`, asserted by `health.test.ts:286`). The Go relay's is a
strict superset (spec §2.1). One relay `/health` becomes **two** endpoints behind the gateway —
the healthcheck configuration is a work item, and `deploy/docker-compose.yml` has one today.

### 10.4 Boot-time hard exits, which are also cross-cutting

The relay `process.exit(1)` on: config validation failure (`server.ts:34-35`), a misconfigured
writer-generation schema (`:50-52`), an unprobeable outbox (`:117`), an unhydratable floor
(`:133`). Go's equivalents `return err` from `run()` → `os.Exit(1)`
(`cmd/cadre-api/main.go:56-59`, `cmd/cadre-relay/main.go:66-69`). Behaviourally equivalent; the
list of *what* is fatal differs (Go relay adds "Redis configured and unreachable",
`cmd/cadre-relay/main.go:290-297`).

### 10.5 Trust-proxy / client IP

`trustProxy` (`app.ts:294`, parsed at `packages/relay/src/config.ts:352-382`, default `false`) is
what makes `request.ip` the `X-Forwarded-For` address. It has exactly two consumers: the rate
limiter's key and the `remoteAddress` field in the request log (`logging.ts:181`). **Both
consumers are missing in Go** (§2, §7), so the setting has nothing to configure there — grep for
`X-Forwarded`, `RemoteAddr`, `trustproxy` across `services/api` returns zero hits. Restoring
either feature in Go restores the need for the setting, and getting it wrong in the permissive
direction is what lets any caller name its own rate-limit key (`config.ts:348-351`).

### 10.6 `Expect: 100-continue`

Go's `notServedHere` drains the body specifically so that a refused write and an unconfigured one
emit the same interim response (`recovery.go:174-185`, *"`net/http` emits `100 Continue` when a
handler first reads the body"*). Fastify/Node emit `100 Continue` automatically when a
`checkContinue` listener is absent, so the relay answers every `Expect:` request the same way.
Not a divergence — recorded because it is the only place either codebase reasons about interim
responses, and a naive Go port of a route that never reads its body reintroduces the signal.

### 10.7 Response-body `null` vs `[]`

Not middleware, but systematically cross-cutting: a nil Go slice marshals to `null` where
`.map()` produces `[]`. Every list route in Go pre-allocates for this reason
(`internal/server/accounts.go:343-348`, `internal/server/recovery.go:212-215`,
`internal/relay/archive_routes.go:141-143`). All 40 ported routes need the same treatment;
`GET /machines`, `GET /workspaces`, `GET /org`, `GET /users`, `GET /auth/devices`,
`GET /workspaces/:id/members`, `GET /projects/:id/members`, `GET /workspaces/:id/auth-keys`,
`GET /workspaces/:id/projects` and `GET /machines/:id/keys` all return arrays.

### 10.8 Timestamp formatting

`new Date(ms).toISOString()` (`app.ts:185-187` and ~20 other sites) vs
`at.UTC().Format("2006-01-02T15:04:05.000Z")` (`internal/server/accounts.go:194-196`). Three
fractional digits, `Z` suffix, UTC relabelling of a zero-offset Prisma `timestamp(3)`. Correct in
Go today; a ported route that uses `time.RFC3339Nano` emits six digits and a field shape no
client parser has seen.

---

## Must fix before the TypeScript relay is deleted

Ranked most dangerous first. "Dangerous" = likeliest to change client behaviour silently or to
remove a security control without any test going red.

### 1. `auth.RequireUser` refuses machine tokens; seven of the 40 routes accept them

`middleware.go:85-91` refuses `kind: "machine"` on **every** guarded route, by design
(`middleware.go:45-56`). Seven routes in the port set admit a machine principal today:
`GET /machines`, `GET /machines/:id/{sessions,owner,fence,shares}`, `GET /users`,
`GET /ice-servers` (§1.4).

**What changes for a client.** The daemon holds a machine token (`forwarder.ts:169-187`). After
the port: `GET /machines/:id/owner` returns 401 and `forwarder.ts:198` **throws**, so the uplink
never starts — loud. But `GET /machines/:id/shares` returns 401 and `forwarder.ts:409` returns
`null`, commented *"older relay: sharing simply stays off"* — so every machine share and key
grant silently stops being published, and `GET /ice-servers` returns 401 twice and
`forwarder.ts:571` returns `[]` — so WebRTC silently degrades to host candidates and all traffic
falls back to relayed forwarding. Two of the three failures produce no error anywhere.

**Why it matters:** it is a functional regression that no route-shape test detects, and the
mitigating "older relay" fallbacks were written to tolerate a *missing* route, so they absorb the
401 as a supported condition.

### 2. Rate limiting disappears entirely

100 req/min per IP on every route except `/health` (`app.ts:360`, `app.ts:427`) becomes nothing
(§2). No Caddy `rate_limit` either.

**What changes for a client.** Nothing — that is the problem. `POST /auth/login`,
`POST /auth/register`, `POST /auth/challenge` and `POST /auth/device/poll` become unbounded for
an anonymous caller. Login runs argon2 at 19 MiB per hash, bounded only by
`password.MaxConcurrentHashes` (a concurrency cap, not a rate), so the cost of a credential-stuffing
run against `cadre-api` drops from 100 attempts/minute/IP to whatever the semaphore admits.
Secondary: the desktop's 429 advice string (`packages/client/src/relay/errors.ts:22`) becomes
dead code, and the `x-ratelimit-*`/`retry-after` headers vanish from every response.

### 3. The relay cannot be drained, so "it has stopped writing" cannot be proven by stopping it

There is no signal handler in `packages/relay/src/server.ts` (grep-verified, §9), and
`deploy/relay.Dockerfile`'s `CMD ["sh", "-c", …]` puts `sh` at PID 1, so SIGTERM never reaches
node and node dies on SIGKILL up to 10 s later.

**What changes:** spec §5 step 8 ("stop admission, drain … then confirm zero live writers") has no
mechanism to execute. A `docker stop` that returns successfully proves the *shell* exited; an
in-flight `POST /archives/:id/chunks` transaction can commit after that. Deleting the fence at
step 9 on the strength of a returned `docker stop` removes the last thing that would have refused
that write.

**Concretely:** bump the generation away from `cadre-relay` **before** the container stops (any
straggler is then refused with `writer_generation_fenced`, `app.ts:345-348`), and gate step 9 on
`pg_stat_activity` showing no session for the relay's role **after**
`docker inspect -f '{{.State.Running}}'` reports false — not on `docker stop` exiting.

### 4. A database blip turns 401 into 503 (or 503 into 401, depending on direction)

TS: any throw from the epoch floor is swallowed into `null` → `401 {"error":"unauthorized"}`
(`auth.ts:218` inside the `try` closed at `:232`). Go: `ErrFloorUnavailable` →
`503 {"error":"service unavailable"}` (`middleware.go:75-80`), specifically so a Postgres outage
does not log out the fleet.

**What changes for a client.** During a Postgres blip, `packages/daemon/src/archive/client.ts:50`
treats 401 as "token expired": it re-authenticates and retries once, then `archiver.ts:333`
classifies `status < 500` as a decision and stops retrying — so under the current relay a floor
outage burns a token refresh and then permanently stops that flush. Under Go the same outage is a
503 that `archiver.ts:333` **does** retry. The Go behaviour is correct and the change is
desirable, but it is a behaviour change on an authenticated path and must be stated, not
discovered: any client that treats 5xx as fatal (`packages/client/src/relay/errors.ts:26`,
*"The relay is unavailable"*) will now surface an outage banner where it previously showed a
sign-in prompt.

### 5. `encoding/json` case-folds field names on `cadre-api`, and the 40 routes land there

`internal/server/{recovery,accounts}_writes.go` decode into structs, so
`{"RecoveryPublicKey": …}`, `{"UserID": …}`, `{"ROLE":"owner"}` are accepted where zod strips them
and then fails the required field (`recovery_writes.go:104-106`). The archive plane and the WS
protocol avoid this by decoding through `objectMembers` (`internal/relay/jsonmembers.go:9-30`),
and that file records the two concrete cases where struct decoding admitted a message the TS
relay dropped — including one where `{"targetUserId":null}` turned a targeted frame into a
**scope broadcast**.

**What changes.** 31 of the 40 routes go to `cadre-api`, and the routes among them that carry a
`role` field (`POST/PATCH /workspaces/:id/members`, `POST/PATCH /projects/:id/members`,
`POST /workspaces/:id/auth-keys`, `POST /workspaces/:id/invites`) enforce
`parsed.data.role !== "owner"` (`app.ts:976`, `:1023`) and `isRedeemableRole`
(`app.ts:1564`, `store.ts`). A struct decode accepting `{"role":"member","ROLE":"owner"}` — Go
applies members in document order, last match wins — turns a validated role clamp into a
privilege escalation. **These routes must decode through `objectMembers`, not through a struct.**
This is the one item on this list where the divergence is exploitable rather than merely
observable.

### 6. Oversize bodies: 413 becomes 400, and the archive ceiling drops 16×

`413 {"statusCode":413,"code":"FST_ERR_CTP_BODY_TOO_LARGE",…}` becomes
`400 {"error":"bad request"}` (`recovery_writes.go:602-604`, recorded at `:114-116`), and the
archive plane's limit is 64 KiB rather than 1 MiB (`archive_routes.go:1099`).

**What changes for a client.** `daemon/src/archive/archiver.ts` classifies any `status < 500` as
a decision and does not retry (`:333`), and `handleFlushError` increments `consecutiveFailures`
for an unrecognised 4xx (`:495`) — five of those mark the archive **failed**. A chunk body that
crosses 64 KiB therefore fails the archive permanently instead of producing a distinguishable
413. Registered chunk bodies are small today, but `POST /archives/:sessionId/keywraps` and
`POST /machines/:id/key-grants` carry base64 ciphertext whose size is set by the number of
grantees.

### 7. Every per-request log line and the `x-request-id` correlation header disappear

`app.ts:302-304` sets `x-request-id` on every reply — errors, 404s and static files included —
and `logging.ts:161-191` defines the only redacting logger in the system (75 redact paths, a
query-parameter allowlist that exists because the relay **emails**
`GET /auth/verify?token=…`, and a `req` serializer that drops headers entirely). Go writes no
request log and no correlation header (§7).

**What changes.** A user reporting a failure has no id to quote; an operator has no request line
to correlate a 500 against. This will be rebuilt eventually, and the second-order risk is that it
gets rebuilt **without** the redaction fence — at which point `req.url` for `GET /auth/verify`
puts a live email-verification token into the log, which is the exact failure `logging.ts:36-43`
was written to prevent.

### 8. 404 and 405 change shape

Fastify 404 is `{"message":"Route GET:/x not found","error":"Not Found","statusCode":404}`;
`http.ServeMux`'s is `404 page not found\n` as `text/plain`. Fastify answers **404** for a wrong
method where Go answers **405 + `Allow`**.

**What changes for a client.** `packages/client/src/relay/errors.ts:30-32` reads the `error` field
and falls back to the raw text, so a Go 404 renders as *"… failed (404): 404 page not found. The
relay has no record of it"* — cosmetically worse but survivable. The 405 is the real one: it has
no entry in the `ADVICE` map (`errors.ts:17-22`), so the user gets a bare status number, and any
client that treats "404 means the relay is old, degrade gracefully" (which is exactly what
`forwarder.ts:409` and `archiver.ts` do) will now see a status it has no branch for.

### 9. No `Content-Type` enforcement in Go

Fastify answers `415 FST_ERR_CTP_INVALID_MEDIA_TYPE` for an unregistered media type; Go parses
any body as JSON (`recovery_writes.go:109-112`). All these routes are Bearer-authenticated or
credential-bearing, so there is no CSRF consequence — but `POST /auth/logout`,
`POST /auth/device/poll` and `POST /auth/refresh` become reachable from a browser
`fetch(..., {mode:"no-cors"})` with `Content-Type: text/plain`, which sends no preflight. The
bodies carry secrets an attacker would have to already possess, so this is a hardening loss
rather than a hole. Recorded because the relay had the control and the port drops it.

### 10. Static assets and the second `/health` are unrouted

Deleting the relay deletes `/`, `/login`, `/register`, `/verify` and `/device`
(`app.ts:1754-1763`) with no Go successor (§10.2), and turns one `/health` into two with
different bodies (§10.3). Both are gateway work items that spec §3's prefix table does not cover;
neither is a handler port.
