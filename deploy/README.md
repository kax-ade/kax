# CADRE self-host stack

Five services: `caddy` (TLS termination), `relay` (auth + registry + signaling + TURN
credentials), `postgres`, `redis` (used from Phase 0c), and `coturn` (active in Phase 4).

The relay consumes `REDIS_URL` for cross-node presence and room fan-out via the
socket.io Redis adapter, and degrades to single-node in-memory presence when unset.

**`caddy` is the only service published to a public interface.** The relay speaks
plaintext HTTP and has no host binding at all; postgres and minio publish to `127.0.0.1`
for local tooling, and coturn uses host networking because TURN needs the real
interfaces. See [TLS](#tls) for what that needs from you before the stack will come up
usefully.

## Prerequisites

Beyond Docker, TLS termination needs two things that are not in this repo:

- **A DNS name that resolves to this host**, set as `CADRE_RELAY_DOMAIN`. Caddy asks a
  public CA for a certificate for that exact name, and the CA checks the claim by
  connecting to it.
- **Inbound `:80` and `:443` reachable from the internet.** `:443` is where the relay is
  served and `:80` carries the ACME HTTP-01 challenge and the HTTP→HTTPS redirect. Only
  `:443` is strictly load-bearing for issuance - Caddy falls back to the TLS-ALPN-01
  challenge on `:443` when HTTP-01 cannot complete - but open both unless you have a
  reason not to: you lose the redirect otherwise, and TLS-ALPN-01 becomes a single point
  of failure for renewal.

Neither applies if you are only testing locally; see
[Testing TLS without a domain](#testing-tls-without-a-domain).

## Run

1. `cp .env.example .env` and fill in real values - `CADRE_RELAY_DOMAIN` and
   `WEB_BASE_URL` are the two this section depends on, and they name the same host.
   Generate the admin keypair and print its public key:
   `node -e "const n=require('tweetnacl');const k=n.sign.keyPair();console.log('pub:',Buffer.from(k.publicKey).toString('base64'));console.log('sec:',Buffer.from(k.secretKey).toString('base64'))"`
   Keep the secret key safe - it is your admin identity.
2. `docker compose up -d --build`
3. Relay: `https://<CADRE_RELAY_DOMAIN>`; Postgres bound to `127.0.0.1:15433` for local
   tooling (5432 is often taken by a native Postgres); coturn serves STUN/TURN
   for Phase 4 signaling.

Migrations run automatically on relay start (`prisma migrate deploy`).

## TLS

`cadre login` posts a password to `/auth/login` and gets a JWT back, and
`cadre login --key` posts a workspace auth key to `/enroll/machine`. Those are
credentials on the wire, so the stack terminates TLS in front of the relay and the relay
itself publishes no host port (issue #5).

**Caddy, not Traefik.** Three reasons, in order of weight:

- Automatic HTTPS is the default rather than a configuration: a hostname and an upstream
  is the whole file. Traefik needs a static config, a dynamic config, a certresolver and
  a label on every routed service to reach the same place.
- **Caddy needs no access to the Docker socket.** Traefik's label-based discovery is
  driven by a bind mount of `/var/run/docker.sock`, which is root-equivalent control of
  the host daemon, handed to the one container that is exposed to the internet. On a
  change whose entire purpose is to reduce exposure, that is the wrong direction.
- WebSocket upgrades need no per-route configuration, which matters here because the
  relay is not a plain REST service (below).

Caddy also has a local CA built in, which is what makes the no-domain path below
possible without a second tool.

### What goes through the proxy

Everything on one upstream: REST, the browser bundle (`/`, `/login`, `/device`) and
**socket.io** (`/socket.io/`) are one Fastify server on one port.

socket.io is the part worth being careful about - registry, presence and frame
forwarding all ride it, and the relay offers both of its transports
(`RELAY_SOCKET_OPTIONS` in `packages/relay/src/live.ts`). A client starts on long-polling and
upgrades, so a proxy that broke polling would break connection setup rather than just a
fallback. Caddy v2 hijacks the connection on any `101 Switching Protocols` and streams
proxied responses instead of buffering them, so both work with no `@websockets` matcher
and no `header_up Connection` lines - the Caddy **v1** recipe still circulating for this
is a no-op here. `deploy/caddy/Caddyfile` says the same thing at the line that omits it.

Verified, not assumed - see [What was and was not
verified](#what-was-and-was-not-verified).

### Testing TLS without a domain

Set `CADRE_RELAY_DOMAIN=localhost` and Caddy signs with its own CA - localhost,
`*.localhost` and bare IPs are routed to the internal issuer automatically, with no
ACME round trip and no public DNS. The dev override wires this up:

```
cd deploy
CADRE_RELAY_DOMAIN=localhost \
  docker compose -f docker-compose.yml -f docker-compose.dev.yml --profile proxy up -d
curl -k https://localhost/health
```

`-k`, or `--cacert` pointed at Caddy's root, because the certificate is signed by a CA
nothing trusts yet:

```
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ./caddy-root.crt
curl --cacert ./caddy-root.crt https://localhost/health
```

For a name that is *not* localhost - a LAN hostname such as `cadre.lan` - Caddy would
try public ACME and fail, so name the issuer explicitly in `.env`:

```
CADRE_RELAY_DOMAIN=cadre.lan
CADDY_TLS_DIRECTIVE=tls internal
```

`CADDY_TLS_DIRECTIVE` holds the whole directive rather than just its argument because
`tls` with an empty argument is a Caddyfile parse error, so an unset variable has to
erase the line rather than blank it. Empty - the default - is the production setting.

### Certificates are state

`caddydata` holds the issued certificates *and* the ACME account key. Losing it is not a
slow-burn problem: Caddy re-issues from scratch on the next boot, and Let's Encrypt
allows 5 certificates per name per week. A few `docker compose down -v` cycles is enough
to be rate-limited out of your own relay for a week. Back the volume up, or at minimum
do not pass `-v` to `down` out of habit.

### The relay behind a proxy

Two things follow from the relay no longer seeing clients directly, and
`docker-compose.yml` sets `TRUST_PROXY=true` for both:

- **The rate limiter keys on `request.ip`.** Untrusted, that is Caddy's container
  address for every request in the deployment - so the 100/minute limit becomes a single
  bucket shared by all users rather than one per client.
- **So does the request log.** `remoteAddress` in every record would read as the same
  container address, which is no help to anyone investigating anything.

`TRUST_PROXY` defaults to `false` in the relay itself, and that asymmetry is deliberate:
believing `X-Forwarded-For` is only safe when the caller cannot have written it. Two
things make it safe here, and it is worth being precise about which does the work.

**Caddy replaces the header rather than appending to it.** An incoming
`X-Forwarded-For` from an untrusted peer is discarded and rewritten with that peer's
address, so a public client that sends `X-Forwarded-For: 1.2.3.4` does not get to choose
its own rate-limit key. Measured: that request is attributed to the real client address,
not to `1.2.3.4`. This is what makes `true` - rather than a hop count - correct here.

**`expose` is documentation, not an ACL.** It is worth saying plainly, because the
tempting version of this paragraph is "nothing but Caddy can reach the relay" and that is
not true: the relay has no *host* binding, but every container on the compose network can
open `relay:8787` directly, and one that did could set any `X-Forwarded-For` it liked.
That is a much weaker threat than the open internet - it needs a container on this
network already - but the trust boundary is the network, not the proxy.

**Putting something else in front of Caddy takes more than changing this setting.** A CDN
or an outer load balancer is an untrusted peer as far as Caddy is concerned, so Caddy
discards the client address it forwarded and writes the CDN's - and once that has
happened no relay-side setting can recover it, which would make the CDN the rate-limit
key for all of its users. Configure Caddy's own `trusted_proxies` first, then narrow
`TRUST_PROXY` to a hop count or an address list to match.

Leave it `false` for a relay that is directly reachable, where trusting the header would
let any caller choose its own rate-limit key.

### What was and was not verified

Measured against a live stack (`CADRE_RELAY_DOMAIN=localhost`, Caddy's internal CA, the
production `relay.Dockerfile` image):

- `docker compose config` parses, and `caddy validate` adapts the Caddyfile in both the
  ACME and `tls internal` modes.
- **The plaintext port is gone.** `docker compose ps` shows the relay as `8787/tcp` with
  no host binding, and `curl http://localhost:8787/health` from the host fails to
  connect while the relay answers on `127.0.0.1:8787` *inside* its own container.
- `GET /health` returns `200 {"status":"ok",...}` over HTTPS through Caddy, from the
  host and container-to-container.
- `POST /auth/register` and `POST /auth/login` return `200` over HTTPS - the credential
  path this issue is about.
- **socket.io works on both transports.** An authenticated client connects with
  `transports: ["polling"]` and with `transports: ["websocket"]` (a real `101` Caddy
  passed through), and with the default pair it connects on polling and reports
  `engine.transport.name === "websocket"` afterwards, i.e. the upgrade completed through
  the proxy. In all three a `room` event round-trips a server-generated `{"ok":false}`
  ack, so this is data flowing over the open socket rather than a handshake that merely
  started.
- **`TRUST_PROXY` does what it claims**, measured both ways against the same request:
  with it on the relay logs `remoteAddress` `192.168.16.1` (the client), with it off it
  logs `192.168.16.5` (Caddy's container address). `packages/relay/src/trust-proxy.test.ts`
  pins the same behaviour as a unit test.
- **A client-supplied `X-Forwarded-For` does not survive Caddy.** A request carrying
  `X-Forwarded-For: 1.2.3.4` through the proxy is still logged as `192.168.16.1`, so the
  header the relay trusts is the one Caddy wrote.

One thing found while measuring, worth knowing before it costs you an afternoon: **if the
Docker host sets `HTTP_PROXY`/`HTTPS_PROXY`, Caddy will dial the relay through it.** Go's
transport reads those from the environment, and Docker Desktop injects them into every
container when a system proxy is configured, so `relay:8787` - a name that only exists on
the compose network - gets sent to an external proxy and the site answers `502` (or a
redirect, if the proxy has opinions). `NO_PROXY` covering `localhost,127.0.0.1` does not
help, because the upstream is neither. Add `relay` to `NO_PROXY` on the caddy service, or
clear the proxy variables there.

**Not verified, and not claimable from here:**

- **ACME issuance end to end.** There is no public domain and no reachable `:80`/`:443`
  on this machine, so no certificate has been obtained from a real CA by this
  configuration. The internal-CA path exercises the same Caddy TLS machinery and the
  same proxying, but the challenge itself is untested.
- **HTTP/3.** `443/udp` is published and Caddy serves h3 by default; nothing has
  connected over it.
- **TURN over TLS.** Still off - see below.

## TURN over TLS: still deferred

`coturn/turnserver.conf` keeps the stanza commented, and now says why in the file. The
short version:

- The port that matters is **:443**, because the networks this feature exists for are
  the ones that block UDP and pass only what looks like HTTPS. Caddy binds :443 to
  terminate TLS for the relay, and coturn runs on `network_mode: host`, so on a
  single-host deployment they cannot both have it. Moving TURN-TLS to 5349 puts it back
  behind the firewalls it was meant to get through.
- coturn reads `cert`/`pkey` once at startup and does not watch them, so pointing it at
  Caddy's ACME store works until the first renewal and then serves an expired
  certificate until someone restarts the container.

Enabling it is a deployment decision - a separate host, a second IP, or a TLS
multiplexer in front of both - plus a real UDP-blocked network to validate against.
DESIGN.md §11 lists it as "configured but untested"; that is still accurate, and no test
in this change touched it.

## Configuration

`.env.example` documents every variable the relay reads — purpose, default, and which
mode makes it required — and `docker-compose.yml` passes all of them through. Compose
expands an unset `${VAR}` to an empty string, and the relay treats empty as unset, so
leaving an optional line out of `.env` is safe.

**Misconfiguration stops the relay.** `packages/relay/src/config.ts` validates the
environment before anything listens, collects *every* problem, and exits with all of
them at once (one restart per typo is not a debugging loop anyone should have to run).
`RELAY_LOG_LEVEL` is the one exception: `buildApp` reads it itself and reports an
unrecognised value at `warn` rather than refusing, so a typo there cannot take a relay
down over log verbosity.

```
[relay] relay configuration is invalid (2 problems); see deploy/.env.example:
  - WEB_BASE_URL is required: it is the origin email verification links and the device-flow
    verificationUrl point at, and the relay cannot guess how it is reached from outside
  - SMTP_URL is required when EMAIL_TRANSPORT="smtp" (smtp://user:password@host:587)
```

Always required: `RELAY_JWT_SECRET` (≥ 32 chars), `DATABASE_URL`, `WEB_BASE_URL`. Compose
additionally needs `CADRE_RELAY_DOMAIN`, which is caddy's rather than the relay's, so a
missing one is a caddy startup error and not one of the messages above.

`WEB_BASE_URL` has no default on purpose. It used to fall back to
`http://localhost:8787`, so a deployed relay mailed every user a verification link to
*their own* machine and handed the device flow — now the only human sign-in path — the
same dead URL. Both looked like a healthy relay.

The rest are required only in the mode that uses them:

| Variable | Required when |
| --- | --- |
| `EMAIL_TRANSPORT` | `REQUIRE_EMAIL_VERIFICATION=true` — you have to say where verification mail goes |
| `SMTP_URL`, `EMAIL_FROM` | `EMAIL_TRANSPORT=smtp` (the default `cadre-relay@localhost` is undeliverable) |
| `TURN_SECRET` | `TURN_URL` is set — and vice versa; half a pair issues no TURN credentials at all |
| `TURN_URL` | `TURN_TLS_URL` is set |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET` | any one of the three is set — a partial set used to disable archiving silently |

Values are checked as well as presence: URLs must carry the scheme they need
(`postgresql://`, `redis://`, `smtp://`, `turn:`) *and* name a host, `WEB_BASE_URL` must
be absolute `http(s)` with no query or fragment (a trailing slash is dropped), booleans
must be `true`/`false`, `CADRE_BOOTSTRAP_ADMIN_PUBKEY` must be a 32-byte base64 key, and
every duration must be a positive integer — `ACCESS_TOKEN_TTL=1h` used to reach the token
signer as `NaN`. A value that is set is checked even when the feature it belongs to is
off, and secrets are used exactly as given: nothing is trimmed, because the `TURN_SECRET`
the relay signs with has to be byte-identical to the one compose hands coturn.

### The browser UI

`relay.Dockerfile` builds `@cadre/relay-web` into `packages/relay/dist/web`, which is
where `WEB_ROOT` defaults to, so the image serves `/`, `/login`, `/register`, `/verify`
and the `cadre login` device page at `/device`.

`@cadre/relay-web` is not a dependency of `cadre-relay` — the bundle is an artifact the
relay serves, not something it imports — so it has to be named explicitly in the image's
`pnpm --filter` arguments. Drop it from those filters and the relay logs

```json
{"level":40,"msg":"no web bundle at <path>; serving API only (/, /login, /device will 404)"}
```

and keeps serving the REST + socket API. That degradation is deliberate: an API-only
deployment is legitimate, and a missing bundle must never keep the relay from booting.

Setting `WEB_ROOT` yourself is the one case that does *not* degrade. An unset `WEB_ROOT`
means "wherever the image put it", so a missing directory there is the API-only
deployment above; an explicit `WEB_ROOT` is a statement that the bundle is at that path,
so if it is not a directory the relay refuses to start rather than 404ing the pages you
just told it where to find.

## The `cadre-api` reader role

`cadre-api` reads the relay's identity and recovery tables and **never writes them** — the
relay holds the writer generation for those table groups, and will until the cutover in
§10.1 of the services-migration architecture. Two layers already enforce that inside the
Go service, and neither is a real boundary: its repositories have no write path (a code
property, protected by review) and its read pool sets `default_transaction_read_only=on` (a
*session* setting, which the session itself can turn off with one statement).

The boundary is a Postgres role granted `SELECT` and nothing else.

### Applying it

```sh
# As a superuser, or as the owner of the relay's tables with CREATEROLE.
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/sql/cadre-api-reader-role.sql
```

**`cadre-api` must have booted against this database at least once first.** The script grants
`SELECT` on `api.authorization_epoch` and revokes from the `api` schema, so on a database where
that schema does not yet exist it stops with

```
psql:cadre-api-reader-role.sql:140: ERROR:  schema "api" does not exist
```

and — because the whole file is one transaction — leaves nothing behind, not even the role.
That is the correct behaviour and not a bug to work around; it just means the deploy order is
"`cadre-api` first, then the grants". The cutover sequence below states it as a numbered step.

That creates `cadre_api_reader`, a **NOLOGIN group role** holding the privileges. It holds no
password, because the file is committed. Create the login account yourself and grant it
membership:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE cadre_api_svc LOGIN PASSWORD 'put-a-generated-password-here';
GRANT cadre_api_reader TO cadre_api_svc;
GRANT CONNECT ON DATABASE cadre TO cadre_api_svc;
SQL
```

Two things to get right, both of which silently defeat the whole exercise:

- **The login role must not be a superuser, and must not own the relay's tables.** A
  superuser bypasses every privilege check, and an owner can always grant itself more. The
  role would look correct in `information_schema` and refuse nothing.
- **`INHERIT` must be left on** (it is the default), or the login role holds the membership
  without the privileges and every read fails.

Verify:

```sh
psql "$DATABASE_URL" -c "SELECT table_schema, table_name, privilege_type
                           FROM information_schema.table_privileges
                          WHERE grantee = 'cadre_api_reader'
                          ORDER BY 1, 2;"
```

Every row must read `SELECT`. Anything else means something granted more than the script does.

### Re-run it after a reset

**A table's privileges are stored on the table, so dropping it takes its grants with it.**
`prisma migrate reset` drops and recreates the relay's tables, which silently leaves
`cadre_api_reader` holding nothing. Re-run the script:

- after `prisma migrate reset` or a restore from a pre-role backup;
- after a relay migration adds a table `cadre-api` must read (add it to the script first);
- after changing `CADRE_API_DB_SCHEMA`.

The script is idempotent and converges rather than accumulating, so re-running it is always
safe. `packages/api/internal/db/reader_role_test.go` exercises all of this against a
throwaway database, including the reset case.

### Why this is not a `cadre-api` migration

It would be tidier in `packages/api/migrations/`, and it would be wrong there. Those run on
**every boot**, so a `GRANT` on a relay table would fail on any database where Prisma has not
run yet — `cadre-api` refusing to start because of another service's table. They would also
put `CREATE ROLE` on the runtime credential's path. And a migration runs *once*: after a
Prisma reset, goose would consider it applied and never restore the grants.

Note this is a different hazard from the standing rule that `api` DDL must not reference
`public` (a Prisma reset cascade-drops cross-schema references). A `GRANT` creates no object
in `api` at all — it is an ACL entry on the relay's own table — so there is nothing for a
reset to cascade into. The failure mode inverts, too: a cascade-dropped foreign key leaves
the guarantee silently gone, while a dropped grant produces `permission denied for table
User` on the very next query.

### Not yet wired by default

`cadre-api` currently opens both its pools from one `DATABASE_URL`, and its **writer** pool
needs full rights on the `api` schema — so pointing that variable at the reader role would
break migrations. Using the role today means running `cadre-api` with a DSN whose account is
a member of it *and* separately provisioning the `api` schema, or waiting for the separate
reader DSN that the write cutover needs anyway. The role, its grants and its tests exist now
so that the boundary is ready before the data is.

## The `cadre-api` writer role, and the cutover ordering

`deploy/sql/cadre-api-reader-role.sql` grants `SELECT` and nothing else, so on its own it
leaves `cadre-api` in a state where the *cutover* would produce a service the database says
is the writer and Postgres refuses every statement from: SQLSTATE 42501, on every recovery
write, until somebody with superuser finds this paragraph.

`deploy/sql/cadre-api-writer-role.sql` is the companion. It creates `cadre_api_writer`, a
second NOLOGIN group role, holding the exact verbs the write path issues — `UPDATE` on
`User` and `Workspace`, `INSERT`/`UPDATE` on `UserRecoveryWrap`, `INSERT`/`DELETE` on
`RecoveryShare` and `OrgRecoveryShare` — and nothing else. No `ALL TABLES`, no default
privileges: a table the relay adds next year must not become writable by another service
because nobody said no.

It also grants the *relay's* login role what it needs to read the generation row, which is
why the file has one line at the top to edit.

### The ordering, which is the whole point

**The grant lands before the bump.** In full — this is the order a rehearsal against a clone
of a real database actually worked in, which is *not* the order an earlier version of this
list gave (see [What the rehearsal found](#what-the-rehearsal-found)):

1. create the `cadre-api` login role, and give it enough to build its own schema:

   ```sh
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
   CREATE ROLE cadre_api_svc LOGIN PASSWORD 'put-a-generated-password-here';
   GRANT CONNECT, CREATE ON DATABASE cadre TO cadre_api_svc;
   SQL
   ```

2. **deploy `cadre-api` first, with `CADRE_API_IDENTITY_WRITER_GENERATION` unset.** Its boot
   runs `CREATE SCHEMA IF NOT EXISTS api` and its goose migrations, which is what creates
   `api.writer_generation` and seeds `('identity', 1, 'cadre-relay')`. **Both role scripts
   fail without that schema**, so this cannot be step 3 as it once was;
3. apply `cadre-api-reader-role.sql`;
4. apply `cadre-api-writer-role.sql`, and grant the login role both memberships:
   `GRANT cadre_api_reader TO cadre_api_svc; GRANT cadre_api_writer TO cadre_api_svc;`
5. deploy the relay that asserts the writer generation — it still holds generation 1, so
   nothing changes. Its boot line reads
   `identity writer generation: asserting api.writer_generation, claiming generation 1 as cadre-relay`;
6. **configure the relay to verify `cadre-api`'s tokens** — `CADRE_API_JWKS_URL` and
   `CADRE_API_ISSUER` (the config refuses a JWKS URL without an issuer). Leave
   `RELAY_ACCEPT_HS256` at its default of `true`: the relay's own HS256 tokens, minted right
   up to the bump, stay valid until they expire. This step is not optional and it is not part
   of "flip the route": see
   [The step that is easy to miss](#the-step-that-is-easy-to-miss);
7. redeploy `cadre-api` with `CADRE_API_IDENTITY_WRITER_GENERATION` set to the generation the
   bump *will* produce, and watch it refuse every write with the `ahead` verdict. Its boot
   line names both halves — `identity-writer="cadre-relay"@1 identity-writes=cadre-api@2` —
   and every mutating route answers 501;
8. **bump** the generation to `cadre-api`;
9. flip the route.

Steps 1–7 change **who writes** not at all, which is the property that matters: holding write
privileges is inert while the generation row names the relay, because every write asserts that
row first. Only step 8 is the flip.

"Reversible" is a weaker claim than it sounds, and step 2 is the reason to say so precisely.
Undoing it means stopping `cadre-api` and revoking the grants; it does **not** mean unmaking
the `api` schema, because goose migrations are forward-only. That costs the relay nothing —
the schema `cadre-api` creates is its own and the relay's tables in `public` are untouched —
with one exception worth reading before you start: an asserting relay is affected by that
schema's *existence*, which is the second bullet under "Two orderings that hurt". Roll back the
*cutover* freely; the schema stays.

#### Performing the bump

There is **no CLI for this.** `writergen.Store.Bump` has no non-test caller, so an operator
performs the bump in SQL. Reproduce what `Bump` does — the `lock_timeout`, the exclusive
row lock, and `generation + 1` — rather than issuing a bare `UPDATE`:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $$
DECLARE
  current_row api.writer_generation%ROWTYPE;
BEGIN
  SELECT * INTO current_row FROM api.writer_generation
   WHERE table_group = 'identity' FOR UPDATE;
  -- Bump raises "no such row" here rather than reporting success over a no-op. A bare
  -- UPDATE would commit having changed nothing, which reads as a completed cutover.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no writer_generation row for table group %', 'identity';
  END IF;
  RAISE NOTICE 'bumping identity: generation % held by % -> generation % held by %',
    current_row.generation, current_row.holder, current_row.generation + 1, 'cadre-api';
  UPDATE api.writer_generation
     SET generation = current_row.generation + 1, holder = 'cadre-api', updated_at = now()
   WHERE table_group = 'identity';
END
$$;
COMMIT;
SQL
```

`FOR UPDATE` is the part that matters: it conflicts with the `FOR SHARE` every in-flight
writer holds, so the bump waits for them to drain rather than landing mid-transaction. The
`lock_timeout` turns "something is still holding the generation" into SQLSTATE 55P03 instead
of a command that hangs forever.

Two things this does **not** reproduce from `Bump`, both of which stay the operator's problem:
it does not refuse an unknown holder (`Bump` rejects anything outside `cadre-relay` /
`cadre-api`, because a typo raises the generation to a service that does not exist and fences
out both real writers), and it does not check the *current* holder — bumping to the holder
already named is legitimate, and is how you fence every in-flight writer of one service.
Spell the holder carefully; there is nothing here to catch `cadre-ap1`.

Measured on a clone of a live database with both services running: **3.1 ms of statement time,
~250 ms wall including process startup.** That number describes an *uncontended* bump — the
clone was idle, so `FOR UPDATE` never actually waited on an in-flight writer. It sets no
expectation for a production cutover, where the wait for the drain is the whole cost of this
step and the `lock_timeout` exists precisely because that wait can fail to end.

Both services pick the new generation up **without a restart** — the assertion is a read
inside every write transaction, not boot-time state.

#### The step that is easy to miss

Both services mint tokens up to the bump — the relay signs **HS256**, `cadre-api` signs
**EdDSA** — and the bump ends the relay's half: once its `/auth/login` is fenced it can issue
nothing new, so every token minted from then on is `cadre-api`'s and is EdDSA. Tokens the
relay minted *before* the bump keep working until they expire, which is why
`RELAY_ACCEPT_HS256` stays at its default rather than being turned off in the same change.

A relay that has not been given `CADRE_API_JWKS_URL` cannot verify an EdDSA token at all, so
after the bump it rejects the only kind anyone can still obtain — while `/health` still reads
`ok` and the login that produced the token returned `200`. The failure is entirely on the
relay's side of an otherwise healthy-looking cutover. Measured, both ways, on `GET /workspaces`
carrying a freshly minted `cadre-api` token: without the variables, `401
{"error":"unauthorized"}`; with them, the relay logs

```
[relay] EdDSA token verification enabled (jwks=..., iss=..., hs256=accepted)
```

and serves the request against the real workspace row. Verification is middleware, so the
refusal applies to every authenticated route, but one route is what was actually observed.

#### Rolling back

**A bump alone does not roll a cutover back**, and this is the sharpest edge in the
procedure. `Bump` only ever increments, so the reverse handoff produces
`generation 3, holder 'cadre-relay'` — and the relay claims generation **1** by default, so
it is now refused as `stale` exactly as it was at generation 2. Both services are fenced and
**nobody can write the account tables.** Observed, in exactly that order.

A rollback is therefore two steps:

1. bump back to `cadre-relay` (the same SQL as above with `holder = 'cadre-relay'`);
2. redeploy the relay with `CADRE_RELAY_IDENTITY_WRITER_GENERATION` set to the generation the
   rollback bump produced.

After both, the relay's boot line reads `claiming generation 3 as cadre-relay` and identity
writes serve again. `deploy/.env.example` documents the variable; nothing in this file used to.
What the bump takes with it is now **nothing in the identity group**. Registration, login,
refresh, logout, device enrolment and revocation, the device-authorization poll, email
confirmation (`GET /auth/verify?token=`) and registration under `REQUIRE_EMAIL_VERIFICATION`
are all served by `cadre-api`. Two earlier caveats are gone:

- **A bootstrap admin key no longer blocks the bump.** `CADRE_BOOTSTRAP_ADMIN_PUBKEY` used to
  make the relay fail to *boot* after a cutover, because seeding the first admin is an identity
  write on its startup path. The relay now logs the refusal and starts, and `cadre-api` performs
  the same seed from the same variable when it holds the generation. Leave the variable set on
  both; whichever service may write does it, and only while the users table is empty.
- **A verifying deployment no longer loses registration.** `cadre-api` sends its own mail; set
  `EMAIL_TRANSPORT` (and `SMTP_URL` / `EMAIL_FROM` for `smtp`) and `WEB_BASE_URL` for it as well
  as for the relay — they are the same unprefixed variables, so one `.env` covers both.

Two orderings that hurt:

- **Bumping before granting** gives you a writer that is authorised and permitted to do
  nothing, while the relay correctly refuses every identity write because it is no longer
  the holder. Nobody can write the account tables.
- **Deploying `cadre-api` before granting the relay its read** takes the relay's identity
  writes down immediately, long before any cutover. `to_regclass('api.writer_generation')`
  *raises* `42501` rather than answering NULL when the schema exists and the caller has no
  `USAGE` on it (measured on PostgreSQL 17.10), so the relay's assertion fails closed from
  the moment `cadre-api` first creates its schema.

  **Step 2 above is exactly this move, and the ordering does not make it free.** Booting
  `cadre-api` first is forced — the role scripts cannot run without the schema — so between
  step 2 and step 4 the `api` schema exists and the relay may hold no `USAGE` on it. Whether
  that window is an outage depends on the relay already running:

  - a relay from **before** the assertion shipped does not read the row at all, and notices
    nothing. This is the ordinary first cutover;
  - a relay that **already asserts** starts failing every identity write the moment step 2
    completes, and keeps failing until step 4 grants it `USAGE`.

  So on any deployment already running an asserting relay, treat steps 2–4 as one maintenance
  window rather than three changes, and apply the writer file immediately after `cadre-api`'s
  first boot. **Not exercised in the rehearsal** — the relay there was started after the
  grants, so this window was never opened. What *was* observed is the benign half: a relay
  pointed at a database with no `api` schema logs `no writer_generation table in this
  database, so the assertion is a no-op` and writes normally.

### What the rehearsal found

The sequence above was executed on 2026-08-15 against a `TEMPLATE` clone of a live
development database — real rows (2 users, 3 refresh tokens, 1 machine, 1 workspace), the
relay's actual 20 applied Prisma migrations, and `cadre-api` connected as a **non-superuser**
`cadre_api_svc` holding only `cadre_api_reader` + `cadre_api_writer`. Everything above that
is stated as measured was measured there. What it proved, and what it did not:

**Proved.**

- **Argon2 compatibility on a real hash.** `POST /auth/login` on `cadre-api` authenticated
  `dev@cadre.local` against an `$argon2id$v=19$m=19456...` hash written months earlier by
  `@node-rs/argon2`, and returned `200` with a token. A wrong password returned `401`. This
  is the claim that had only ever been checked against Go-written fixtures.
- **The grants are sufficient.** Under that role, with no superuser anywhere: register,
  login, refresh, device enrolment, device revocation, `GET /auth/verify`, recovery
  provision, recovery wrap (including the `ON CONFLICT DO UPDATE` re-send) and the two-share
  quorum replacement all succeeded. **No 42501 on any route.**
- **The grants are not excessive.** Ten forbidden writes were refused with `permission denied`:
  `User.passwordHash`, `User.isAdmin`, `User.email`, `DELETE FROM User`, `Device.publicKey`,
  `RefreshToken.expiresAt`, `INSERT INTO DeviceAuthRequest`, `DeviceAuthRequest.userId`,
  `Machine.name`, `Workspace.name`.
- **The relay boots while fenced.** Restarted after the bump *with*
  `CADRE_BOOTSTRAP_ADMIN_PUBKEY` set — the case that used to make it fail to start — it
  logged one `warn` naming the `stale` verdict and served `/health: ok`. Identity writes
  answered `503 writer_generation_fenced` with a diagnostic naming both generations.
- **Data equivalence on values a fixture lacked.** A `User` row whose `passwordHash` is the
  literal string `h` (not an argon2 hash at all) produced `401` from both implementations
  rather than a 500 or a panic. `RefreshToken.deviceId` is NULL on every pre-existing row and
  both services handled it.

**Found, and fixed above.** The ordering (steps 1–4 could not be performed as written — both
role scripts fail with `ERROR: schema "api" does not exist` before `cadre-api` has booted);
the missing token-verification step; the missing second half of the rollback; and the absence
of any documented bump command.

**Found, and not fixed — these are judgement calls.**

- **`cadre-api`'s runtime credential can bump itself.** `cadre_api_writer` holds table-level
  `UPDATE` on `writer_generation`, so `cadre_api_svc` can execute
  `UPDATE ... SET generation = 99` — verified. The relay's grant is deliberately narrowed to
  `updated_at` precisely so it *cannot*, and the writer script calls that "a real second layer
  rather than a formality". The asymmetry is intentional (`Store.Bump` lives in `cadre-api`),
  but since nothing in the deployment calls `Bump`, the service holds a privilege it never
  exercises. Narrowing it to `updated_at` as well, and leaving the bump to the operator's
  psql session, would close the gap at the cost of `Store.Bump`.
- **`cadre-api-reader-role.sql` hard-codes the schema name `api`** in six places, where the
  writer script parameterises it through `SET LOCAL cadre.api_schema`. "Re-run it after
  changing `CADRE_API_DB_SCHEMA`" above cannot work as written for any other schema name.
- **The 501 body names the relay as the holder even when it is not.** A `cadre-api` whose
  claim is *stale* rather than *ahead* still answers "the relay holds the writer generation
  for this table group". The single body is deliberate — it is what makes a refused write
  indistinguishable from an unserved route, which
  `TestARefusedWriteIsIndistinguishableFromAnUnservedRoute` pins — but the wording could be
  neutral without weakening that. It also says "reads the recovery tables" on `/auth/login`.
- **`cadre-api-writer-role.sql`'s footer contradicts its own grants** on `EmailVerification`
  (corrected in that file).

**Not covered, and a production cutover would still meet it.**

- **No concurrency.** The bump was taken against an idle database, so `FOR UPDATE` never
  actually waited and the 55P03 `lock_timeout` path never fired. The drain is the part of
  step 8 that a production cutover exercises and this did not.
- **The relay's narrowed grant was never tested.** The dev relay connects as the superuser
  `cadre`, so `SET LOCAL cadre.relay_role = 'cadre'` granted the generation-row privileges to
  a role that bypasses every check anyway. That a relay holding only
  `UPDATE (updated_at)` can take its `FOR SHARE` lock — and cannot bump itself — remains
  checked only by the Go tests.
- **Org recovery** (`Workspace` + `OrgRecoveryShare`) needs an admin principal and was not
  exercised; those two grants are unproven against real data.
- **`REQUIRE_EMAIL_VERIFICATION` and SMTP** were not exercised; the run used the default
  console transport with verification off.
- **Scale.** 2 users and 3 refresh tokens. Nothing here says anything about a bump against a
  `User` table large enough for the lock wait to matter.

### Verifying the schema `cadre-api` was written against

§10.1 puts a "verify equivalence against the actual database" step between the read-only
deploy and the writer transfer, and this is how it is discharged.

Every Postgres-backed Go test normally builds its tables from hand-written DDL in
`packages/api/internal/dbtest/*_fixture.go` — 18 `CREATE TABLE` statements transcribed from
`schema.prisma` and the migrations. That is fast and needs no Node, and it has one failure
mode that matters more than everything it buys: a column a Prisma migration added that a
fixture lacks passes every Go test and raises `42703` in production. The fixtures test Go
against Go's idea of the relay's schema.

Two checks close that, both opt-in behind `CADRE_API_REAL_SCHEMA`, because they need `pnpm`
and the relay's `node_modules` and `go test ./...` must keep passing on a machine with
neither.

**The cheap one, which is what belongs in CI.** Two throwaway databases — one at the
relay's migration head, one built from the fixture DDL — compared table by table:

```sh
cd packages/api
CADRE_API_REAL_SCHEMA=1 DATABASE_URL='postgresql://cadre:<pw>@127.0.0.1:15433/cadre' \
  go test -count=1 -run 'TestFixture.*MatchTheRelayMigrations' ./internal/dbtest/
```

Seconds, and it names the drift rather than leaving a suite three packages away to trip
over it. It compares, for every table a fixture declares: column presence, type (including
the `timestamp(3)` precision), nullability, whether a default exists, and the unique indexes
and foreign keys. A fixture is allowed to be **narrower** than the real table — that is what
a test needing three columns of `User` looks like — so a column present only in the relay's
schema fails the check only when it is `NOT NULL` with no default, which is the one that
breaks an `INSERT`. A foreign key the fixture lacks fails only when the fixture declares the
referenced table too; when it does not, the fixture could not carry the key and the gap is
reported instead.

**The thorough one.** The same variable makes *every* database-backed suite build its
database with `prisma migrate deploy` instead of the fixture DDL:

```sh
cd packages/api
CADRE_API_REAL_SCHEMA=1 DATABASE_URL='postgresql://cadre:<pw>@127.0.0.1:15433/cadre' \
  go test -count=1 ./...
```

Nothing is pointed at the database `DATABASE_URL` names: as always, that connection is used
only to `CREATE DATABASE`, and Prisma is refused outright unless its target is named
`cadre_api_test_*`. The migrated database is built once per migration-set fingerprint and
kept as a template (`cadre_api_test_schema_<hex>`) so the run is not 22 migrations per test;
drop it to force a rebuild.

**Run both before step 5.** The first says the fixtures still describe reality; the second
says the queries still work against it.

### What step 5 still costs

The `identity` table group flips atomically, and after the bump the relay refuses **every**
write to `User`, `Device`, `RefreshToken`, `UserRecoveryWrap`, `RecoveryShare` and
`OrgRecoveryShare`. So the question is not whether `cadre-api` serves *a* route, it is
whether it serves every one of them.

It now serves registration, login, refresh, logout, device enrolment and revocation, the
device-authorization poll, and the six recovery writes. **A deployment that neither requires
email verification nor boots the relay with a bootstrap admin key loses nothing at the
bump.** Two things still stop everyone else, and neither is a privilege problem — no grant
fixes either:

- **`REQUIRE_EMAIL_VERIFICATION=true`.** `GET /auth/verify` stamps `User.emailVerifiedAt`
  and registration has to write an `EmailVerification` row and send mail. `cadre-api` has no
  mail transport, and giving it one is a larger decision than moving a route, so it answers
  501 for `/auth/register` in a verifying deployment rather than creating accounts whose
  addresses were never confirmed. Such a deployment must not perform step 5.
- **`RELAY_BOOTSTRAP_ADMIN_PUBLIC_KEY`.** `bootstrapAdmin` is an identity write on the
  relay's *boot path* rather than a route, so after a bump the relay fails to start rather
  than failing a request — and the fix is therefore a change to the relay, not a route for
  `cadre-api` to add. Unset the variable before step 5.

`POST /auth/device/poll` was the third item on this list and is the one worth remembering,
because it was the flip-breaker an ordinary deployment actually hit. `/auth/device/start`
and `/auth/device/approve` write only `DeviceAuthRequest`, which is not in the group and does
not flip, so the bump left a CLI login reaching "approved" in the browser and never returning
in the terminal. It is served now.

That leaves one table both services write after the bump: `DeviceAuthRequest`. Two writers on
one table is what the generation exists to prevent, and it is tolerable here only because the
writes are disjoint and the grants enforce it — the relay inserts requests and approves or
denies them; `cadre-api` holds `UPDATE ("status")` and nothing else, so it can move an
approved request to `consumed` and can neither mint, approve, extend nor delete one.

## Health

`GET /health` is unauthenticated — a container healthcheck has no token to present — and
answers with status only:

```json
{"status":"ok","checks":{"postgres":"up","redis":"disabled"}}
```

`status` is `ok` when every configured dependency answered and `degraded` when one did
not. A check is `up`, `down`, or `disabled` — the last meaning this deployment does not
run that dependency at all (`redis` with no `REDIS_URL`), which is not the same as down.
Nothing else is in the body: no versions, no hostnames, no error text. A driver error
quotes the connection string it failed to dial, so including it would publish
`DATABASE_URL`'s password to anyone who can reach the port.

**The HTTP status is liveness, not readiness.** It stays `200` while the process can
reply at all, even with Postgres down. Prisma and ioredis reconnect on their own, so a
database failover is a blip the relay rides out; a supervisor that killed it instead
would drop every live uplink, attached viewer and signalling exchange for a fault a
restart cannot fix. Alert on `status: "degraded"` in the body, and let the status code
answer only "does this process need replacing?". Each probe is bounded at one second, so
a hung dependency cannot stall the reply past the healthcheck's own timeout.

The route is exempt from the relay's 100/minute rate limit — a `429` would tell a
supervisor that a healthy process was dead — so the probes behind it are cached for one
second and share a single in-flight round trip. An anonymous flood therefore costs one
`SELECT 1` and one `PING` per second, not one per request. Health requests are logged at
`warn`, so a 10s probe interval does not bury the request log below.

Compose gives `relay`, `postgres` and `redis` healthchecks and makes `relay` wait on
`condition: service_healthy`, so it no longer races Postgres on boot and no longer
depends on `restart: unless-stopped` to converge. Two details in those checks are
load-bearing: `pg_isready` is pointed at `-h 127.0.0.1` because the Postgres image's
first-boot initdb server listens on the unix socket only, and would otherwise report
ready while TCP is still refused; and the Redis check greps for `PONG` because
`redis-cli ping` exits `0` even when the server answers with an error such as `NOAUTH`.

## Logs

The relay logs one JSON record per line to **stdout**. It keeps no log files of its own -
the daemon does that (`cadre daemon logs --follow`), but the relay runs under a supervisor
that already captures stdout, so a second copy on the container filesystem would only be a
disk-fill risk:

```
docker compose logs -f relay
# --no-log-prefix, or the "relay  | " prefix makes every line invalid JSON
docker compose logs --no-log-prefix relay | jq 'select(.reqId=="<id from the user>")'
```

Two records per request, `incoming request` and `request completed`:

```json
{"level":30,"time":1786632205582,"reqId":"9c5f006a-9378-4634-880a-3dfd62d8f653","req":{"method":"GET","url":"/auth/verify?token=[redacted]","host":"relay.example","remoteAddress":"10.0.0.7"},"msg":"incoming request"}
{"level":30,"time":1786632205587,"reqId":"9c5f006a-9378-4634-880a-3dfd62d8f653","res":{"statusCode":400},"responseTime":3.5,"msg":"request completed"}
```

- **`RELAY_LOG_LEVEL`** sets the level: `fatal`, `error`, `warn`, `info` (default),
  `debug`, `trace`, or `silent`. An unrecognised value is reported at startup and `info`
  is used. Request lines are `info`; drop to `warn` to keep only problems.
- **Request id.** Every reply carries an `x-request-id` header holding the same value as
  the `reqId` field on that request's records, so a bug report can quote one string that
  finds the request. An inbound `x-request-id` is reused when it is a short opaque token
  (`[A-Za-z0-9_.:-]{8,64}`), which lets a client correlate its own logs with the relay's;
  anything else is replaced with a fresh uuid rather than trusted into a log line.
- **Secrets are never logged.** Bodies and headers are not serialised at all, query
  parameter values are redacted unless explicitly allowlisted (`/auth/verify?token=...`
  is the reason), and pino `redact` paths censor password/token/auth-key/ciphertext field
  names as a second fence. `packages/relay/src/logging.test.ts` drives real requests
  carrying a password, an access and refresh token, an auth key, a verification token and
  two kinds of E2E ciphertext, then fails if any of them appears anywhere in the output.
  Add a secret-bearing field or query parameter to `packages/relay/src/logging.ts` when
  you add one to the API.
- **The one thing redaction cannot cover** is free text an exception has already built:
  `err.message` and `err.stack` are logged verbatim, so relay code must never interpolate
  a credential or a ciphertext into an `Error` message. Structured error properties are
  redacted like any other field.

## Backup and restore

Two volumes hold everything a relay cannot regenerate:

| Volume | Holds | Losing it means |
| --- | --- | --- |
| `pgdata` | users, devices, workspaces, machines, shares, archive metadata **and every key wrap** | total loss, including of any archive ciphertext that survives |
| `miniodata` | archive chunk ciphertext | archived transcripts are gone; the rest of the deployment is fine |
| `caddydata` | ACME account key + issued certificates | re-issuance, against a limit of 5 certificates per name per week |

Redis has no volume on purpose: presence, socket.io room state and rate-limit counters are
derived, and the relay degrades to single-node in-memory presence without it.

### Taking a backup

`deploy/backup.sh` runs against a **running** stack and needs no downtime:

```
deploy/backup.sh
CADRE_BACKUP_DIR=/srv/cadre-backups CADRE_BACKUP_KEEP=30 deploy/backup.sh
```

It writes `<CADRE_BACKUP_DIR>/<UTC timestamp>/` containing `postgres.dump` (a `pg_dump
-Fc` custom-format dump), `minio-data.tar.gz`, `caddy-data.tar.gz` when that volume
exists, and `manifest.json` with a sha256 of each. Everything lands in a `.partial`
directory that is renamed only after the manifest is written, so a backup interrupted
halfway can never be mistaken for one that finished - which is what lets `restore.sh`
trust what it reads.

Postgres is dumped **before** MinIO, and that order is load-bearing rather than
incidental; the argument is in the header comment of `backup.sh`. In short: a chunk row is
written before its object is uploaded and confirmed after, so dumping the database first
means every *confirmed* chunk in the dump has its ciphertext in the tarball. The reverse
order would produce confirmed rows pointing at ciphertext no snapshot contains.

Two limits of that argument, both stated in the script and worth knowing here:

- Ordering fixes the create race, not the delete race. An object deleted between the two
  snapshots leaves a row in the dump with no ciphertext behind it. Only the two GC sweeps
  in `packages/relay/src/archive/gc.ts` delete objects - unconfirmed chunks, and archives
  past their retention window - and there is no archive-delete route, so in this stack
  that window can only lose things already destined for deletion. **Do not add a bucket
  lifecycle rule to this bucket**; that would put deletions outside the argument.
- The MinIO tar is taken live. Chunk objects are immutable once written so their bytes
  cannot be caught half-updated, but MinIO's own `.minio.sys` metadata tree can be. For a
  strictly quiesced copy, `docker compose stop minio` around the backup; the only cost is
  that in-flight uploads retry.

**Retention.** `CADRE_BACKUP_KEEP` (default 14) complete backups are kept; older ones are
pruned after a new one lands, so a failed run never evicts a good copy. Environment
variables: `CADRE_BACKUP_DIR` (default `deploy/backups/`, gitignored), `CADRE_ENV_FILE`,
`CADRE_COMPOSE_FILES`, `CADRE_BACKUP_HELPER_IMAGE`.

**Where backups live** is a decision this repo cannot make for you, and the default is
deliberately the weakest useful one: `deploy/backups/` on the same host, which protects
against `docker compose down -v`, a bad migration and a fat-fingered `DELETE`, and against
nothing else. A copy on the machine that is on fire is not a backup. Point
`CADRE_BACKUP_DIR` at a different filesystem and sync it off-host - the artifacts are
plain files, so `restic`, `rclone` or `aws s3 sync` from cron all work. Suggested cadence:
hourly retained for a day, daily retained for a fortnight.

**`.env` is not in the backup.** It holds `POSTGRES_PASSWORD`, `RELAY_JWT_SECRET` and the
S3 credentials, and copying it into every backup would replicate all of them into whatever
off-host store you sync to. Its sha256 goes into the manifest instead and `restore.sh`
warns on a mismatch. Keep `.env` in a password manager or a secrets store.

### Restoring

```
deploy/restore.sh deploy/backups/20260814T024715Z          # prompts
deploy/restore.sh --yes /srv/cadre-backups/20260814T024715Z
```

This **destroys** the project's current database and object store. Before anything is
stopped or dropped, the script checksums every artifact against the manifest, reads the
dump's table of contents with `pg_restore --list`, walks the whole tarball with `tar -tz`,
and resolves the MinIO container and volume it is going to replace. A restore that
discovers a truncated dump after it has already dropped the database has turned a
recoverable outage into an unrecoverable one.

Two things it cannot check for you:

- **Version skew.** The relay image must be no older than the dump - the container runs
  `prisma migrate deploy` on boot, so an older database under a newer image migrates
  itself forward, while the reverse leaves rows the code has never heard of. Postgres has
  the same asymmetry, and `restore.sh` warns when the manifest's server version differs
  from the one it is restoring into. MinIO's on-disk format is likewise only guaranteed
  forward; restore under the pinned image or a later one.
- **There is no rollback.** Postgres is replaced before MinIO, so a failure during the
  object-store step leaves a restored database beside a half-replaced store. Both halves
  come from the same backup, so re-running `restore.sh` against the same directory is the
  recovery - it is idempotent, and the drill below exercised exactly that.

### The drill: what was actually exercised

Run on Docker 29.5.2 against a throwaway `cadre-drill` compose project using the
production `relay.Dockerfile` image. Seeded a registered user, a device, a provisioned
recovery key, a workspace with archiving enabled, an enrolled machine, and a session
archive with one real secretbox-sealed chunk uploaded through a presigned URL and
confirmed. Then `docker compose down -v` - both volumes deleted, `docker volume ls`
confirming neither remained - then `restore.sh`, then read the archive back through
`GET /archives/:sessionId/contents` and decrypted it with the USK held outside the
backup:

```
restore: verified postgres.dump
restore: verified minio-data.tar.gz
restore: reading the dump's table of contents
restore: walking the object-store tarball
restore: stopping relay and caddy
restore: starting postgres
restore: resolving the minio volume
restore: recreating the database
restore: restoring postgres dump
restore: stopping minio and replacing cadre-drill_miniodata
restore: starting the stack
restore: done

login              : ok, userId=cmsscbccg0000mk015jrr7l1b (expected cmsscbccg0000mk015jrr7l1b)
userId matches     : true
workspaces         : Drill Workspace (cmsscbck90003mk015yxwha24)
machines           : drill-machine (cmsscbcld0007mk01tqa4wasu)
archive            : cmsscbclp0009mk0110d5nfax status=complete chunks=1 bytes=233
unwrap material    : owner@keyId=0
session key K_s    : unwrapped from ArchiveKeyWrap(owner, keyId=0)
decrypted transcript (233 bytes):
  | {"type":"user","message":{"role":"user","content":[{"type":"text","text":"does the backup restore?"}]}}
  | {"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"CANARY-9f3c1a: restored transcript line"}]}}
CANARY present     : yes
```

Also exercised, each with the running stack left healthy and untouched afterwards:

- restoring the same backup twice (idempotent), and retention pruning to
  `CADRE_BACKUP_KEEP`;
- the `.env`-mismatch warning, and the confirmation prompt's abort path;
- refusal on a corrupted artifact - one byte appended to `postgres.dump` gave
  `restore: postgres.dump checksum mismatch (manifest 42209538..., file 93fa250b...)`;
- refusal on an artifact that is *intact but not restorable* - a garbage file with a
  manifest checksum rewritten to match gave `pg_restore: error: input file does not
  appear to be a valid archive (too short?)` before anything was stopped or dropped;
- refusal to write a backup with no object store - with the MinIO container removed but
  the service still in the compose file, `backup.sh` stopped at `minio is a service in
  this project but its /data volume could not be resolved`, leaving a `.partial`
  directory that can never be mistaken for a backup.

### Archive key material: what a backup of these volumes cannot give you

Transcript archival is end-to-end encrypted, and **the relay never holds a key that opens
anything**. Restoring `pgdata` and `miniodata` restores ciphertext plus the wraps around
the keys; whether that ciphertext is *readable* depends entirely on secrets that live
outside this deployment. Three consequences, in descending order of how badly they bite:

1. **Postgres is part of the archive key material, not just its index.** Each chunk is
   sealed with a per-epoch session key `K_s`, and the only *persisted* form of `K_s`
   anywhere is the sealed copy inside the `ArchiveKeyWrap` and `KeyGrant` rows - the
   daemon's `SessionKeyStore` is an in-memory `Map` with no persistence, so nothing
   regenerates it, and a reader only ever holds `K_s` in memory for as long as it is
   reading. A backup that covers the object store and skips the database therefore
   preserves nothing but noise. Measured on the drill stack: with the object intact in
   MinIO and the chunk row still confirmed, deleting the one `ArchiveKeyWrap` row left
   `GET /archives/:id/contents` returning `unwrap material : NONE`, and the transcript is
   unreadable for good. **For archives, back up both or neither is worth taking** - a
   Postgres-only backup still restores every non-archive thing (users, devices,
   workspaces, machines, shares), it just restores archives you cannot open.
2. **The secrets that open the wraps are not yours to back up.** A wrap is sealed to one of
   three recipients (`packages/relay/src/archive/routes.ts`, `unwrapSessionKey` in
   `packages/client/src/crypto/archive-reader.ts`):
   - `owner` → the user's USK. The relay keeps it only re-wrapped, to a device
     (`UserRecoveryWrap`) and to the printed recovery code (`User.recoveryCodeWrap`), so it
     is recoverable from a surviving device or that code and from nothing else.
   - `grant` → a device secret key, on the user's own machine (`~/.cadre/relay.json` for
     the CLI, the OS keystore for the desktop app).
   - `org` → the org recovery secret, Shamir-split with each share sealed to an admin
     device; reconstructing it needs `threshold` admins present (`RecoveryCeremonyDialog`).

   So the operator's job is not to hold these but to make sure enough of them exist:
   **enable `org-key` recovery mode with a threshold your admins can actually assemble**,
   and make sure users have recorded their recovery code. Do it before you need it - a
   wrap is written when a chunk is sealed, so turning on org recovery later does not
   retroactively wrap archives already written.
3. **Never delete a superseded org recovery key generation.** Archives stay wrapped to
   whichever `orgRecoveryPublicKey` was current when they were written, which is why
   `OrgRecoveryShare` rows carry the generation. Pruning old generations out of the
   database - or restoring a backup taken before a rotation over one taken after - makes
   the archives of the other era unopenable. The same reasoning applies to key epochs
   within an archive: rotation *adds* a `keyId`, and the wraps for earlier epochs must
   survive or everything written before the rotation is lost.

The blunt version: `deploy/backup.sh` guarantees the ciphertext and the wraps survive. It
guarantees nothing about anyone still being able to open them, and no change to these
scripts could.

### What a restore does not recover

- **Anything written since the backup.** RPO is the backup interval, full stop.
- **Redis.** No volume, not restored: presence, socket.io room state and rate-limit
  counters start empty. Users show offline until their clients reconnect.
- **Live state.** Sessions, WebRTC data channels and device-flow codes in progress are
  gone; clients re-establish.
- **Chunks uploaded but not confirmed** when the dump was taken, and any object uploaded
  after it (restored, but with no row referring to it - GC or a storage lifecycle rule
  cleans those up).
- **`.env`.** See above. Without it the stack cannot be started at all.
- **Machine-side state.** `~/.cadre/` on each paired machine holds that machine's identity
  keypair. Restoring the relay brings the `Machine` row back, but a machine that lost its
  own state dir has to re-enroll, and its `KeyGrant`-based access to archives goes with the
  device key it lost.
- **Plaintext transcripts.** The relay never had them; they live on the machine that ran
  the session. Restoring the archive restores ciphertext, and see above for what opening
  it takes.

## Development

### Dev stack: source-mounted, self-reloading relay

`docker-compose.dev.yml` overrides the relay with a dev image that carries only
dependencies. Source is bind-mounted read-only and watched, so editing code
reloads the relay without a rebuild:

```
cd deploy
docker compose --env-file .env -f docker-compose.yml -f docker-compose.dev.yml up -d
docker compose --env-file .env -f docker-compose.yml -f docker-compose.dev.yml logs -f relay
```

- Edits under `packages/{relay,protocol,crypto}/src` restart the relay on their own.
  `packages/relay/tsconfig.dev.json` maps the two workspace deps to their `src`, so
  one watcher covers the whole closure and neither needs a `dist` build.
- **Rebuild (`--build`) only when `pnpm-lock.yaml`, a `package.json`, or
  `prisma/schema.prisma` changes.** The image copies no source, so code edits can
  never invalidate a layer.
- `node_modules` are image-owned and deliberately never shadowed by a mount, which
  keeps the Linux native builds (`@node-rs/argon2`, prisma engines) intact on a
  Windows host.
- Watching uses polling (`CHOKIDAR_USEPOLLING`) because inotify events do not
  cross a Windows bind mount.
- The project is pinned to `name: cadre-dev`. Without it the project name defaults
  to the directory name (`deploy`) and collides with any other stack living in a
  `deploy/` directory — compose will recreate that stack's containers as its own.
- The browser UI is not built in dev, so the relay runs API-only (it logs
  `no web bundle at ...`) and `/`, `/login` etc. return 404 while the REST + socket
  API work normally. Use the desktop app against this relay.
- **The dev override puts the plaintext port back**, on `127.0.0.1:8787` - the loopback
  interface specifically, since a bare `8787:8787` would publish an in-development relay
  to whatever network the laptop is on. TLS in front of a process that restarts on every
  keystroke is only ceremony, so `caddy` is behind a `proxy` profile here and does not
  start unless you ask for it (the "Testing TLS without a domain" recipe above is how).
  `TRUST_PROXY` is `false` in dev to match: with the port published, anything that can
  reach it could otherwise set its own `X-Forwarded-For`.

### Migrations

Create/evolve the Prisma migration against the compose Postgres:

```
docker compose up -d postgres
# Author migrations against a DISPOSABLE database, never `cadre`. `migrate dev` diffs the
# schema and can offer to reset, and `cadre` is the database the dev relay is using — a
# reset there costs your account, workspace and machine auth keys. Route through the
# `prisma` script rather than `exec prisma`: it refuses destructive subcommands against a
# database whose name does not mark it disposable. (`migrate deploy` is forward-only and
# is not gated, so the boot path is unaffected.)
DATABASE_URL=postgresql://cadre:<pw>@localhost:15433/cadre_test \
  pnpm --filter cadre-relay prisma migrate dev --name <name>
```

Commit the generated `packages/relay/prisma/migrations/`. The relay applies
migrations on start (`prisma migrate deploy`).

## TURN/STUN

Set `STUN_URL`, `TURN_URL`, optional `TURN_TLS_URL`, `TURN_SECRET`, and
`TURN_TTL_SECONDS` in `.env`. Generate `TURN_SECRET` with
`openssl rand -hex 32`; the relay uses it to issue ephemeral coturn credentials.

Open UDP/TCP `3478` and the coturn relay range `49160-49200` on the host. For
cloud hosts with 1:1 NAT, set `external-ip=<PUBLIC_IP>/<PRIVATE_IP>` in
`coturn/turnserver.conf`.

`TURN_TLS_URL` is still the odd one out: the relay will hand it to clients if you set it,
but nothing in this stack serves it. See
[TURN over TLS: still deferred](#turn-over-tls-still-deferred).

## Pairing a machine

Machine invites were replaced by workspace auth keys — `POST /invites` now returns
410. Sign in as a human, make a workspace once, then mint a key per machine:

```
cadre login https://<CADRE_RELAY_DOMAIN>    # device flow; writes ~/.cadre/user.json
cadre workspaces create Dev                 # once per workspace
cadre invite --name dev-machine             # once per machine
```

Name the key (`--name`) if you want to be able to find it again: revocation is by key id, and
`cadre invite list` is where you look one up.

`cadre invite` prints the two lines the machine's owner runs, in this order:

```
cadre login https://<CADRE_RELAY_DOMAIN>                                        # sign in as a human
cadre login https://<CADRE_RELAY_DOMAIN> --key <authKey> --name <machine-name>  # redeem the key
```

The order matters and the CLI enforces it. Redeeming the key is what makes the *person* a
member of the workspace: the relay reads the bearer token on `POST /enroll/machine`, attributes
the machine to whoever redeemed it and adds them to the key's workspace at the key's role. Run
the second line before the first and the machine would join a workspace its owner cannot see —
so `cadre login --key` refuses rather than spending a single-use key on that outcome. A headless
machine that nobody signs in on is the legitimate version of that, and says so: `--machine-only`.

This used to be four hand-run `curl`s (register, login, create workspace, mint key) and a
`jq` most machines do not have. The route those curls used, `POST /workspaces/<id>/auth-keys`,
is unchanged and still there for scripts — `cadre invite --json` prints that route's
`{ authKey, info }` plus an `enrollCommand` string.

### What the credential is

An auth key is a **bearer secret**: whoever holds it enrols a machine into that workspace
at that role. The defaults and the bounds follow from that, and the ones marked
*relay-enforced* hold no matter what client is calling:

- **Single use** by default (`--uses <n>` raises it). `--uses 0` — the relay's spelling of
  *unlimited* — is refused by the CLI. The route still accepts it for a fleet key minted by
  a script; nothing an admin types by hand mints one.
- **One hour** by default (`--ttl 30m|2h|7d|<seconds>`). *Relay-enforced:* no key may be
  given a life longer than **30 days**, and `INVITE_TTL_MS` is clamped to the same bound, so
  a mistake in `.env` cannot mint a standing secret either.
- **Scoped** to one workspace and one role. *Relay-enforced:* minting needs `owner` or
  `admin` in that workspace; anyone else gets a uniform 401 that does not even confirm the
  workspace exists.
- **Revocable** with `cadre invite revoke <keyId>`, which stops any further enrolment at once,
  including with a key already handed out. `cadre invite list` shows each key's state
  (live / spent / expired / revoked), who minted it, when, and when it expires.
- **Stored hashed.** The relay keeps only SHA-256 of the key, the minting CLI writes it to no
  file, and the request logger's redaction fence covers the `authKey` field
  (`packages/relay/src/logging.ts`, whose test mints a key, enrols with it and then fails if the
  raw key appears anywhere in the log). A key lost in transit is re-minted, not recovered.

Use `--uses`/`--ttl` in *both* directions: a long-lived fleet key is a legitimate thing to
want, and it is also the thing worth revoking first if a laptop is lost.

### What redemption grants

Redeeming a key with a signed-in identity does two things beyond enrolling the machine, and
three bounds keep them from being a way to change anyone's role. All are *relay-enforced*.

- **The machine belongs to the redeemer,** not to the minter. That is what makes a teammate's
  `cadre ps` show the laptop they just enrolled; the minting admin keeps their view of it
  through workspace membership rather than through owning someone else's machine.
- **The redeemer joins the workspace at the key's role** — which is `member` by default,
  and can never be `owner`: `POST /workspaces/<id>/auth-keys` refuses that role, and a key
  that carries it anyway (a row predating that bound, say) grants no membership at all rather
  than an owner one.
- **An existing role is never rewritten,** in either direction. A `member` key cannot promote
  anyone, a stale `admin` key cannot undo a demotion, and a `viewer` key handed to the owner
  cannot demote them. Changing a role is `PATCH /workspaces/<id>/members/<userId>` and only
  that.
- **A bad token is refused, not ignored.** A request carrying an `authorization` header that
  is not a live user token gets a 401 and the key stays unspent, rather than silently
  degrading to an anonymous enrolment nobody can undo.

### What the credential is *not*

Four limits worth knowing before you paste one into a chat window.

- **Revocation does not un-enrol.** If the key was already redeemed, revoking it stops the next
  enrolment and nothing else: the machine stays in the workspace, and the relay has no
  `DELETE /machines/:id` to remove it with. Treat a redeemed leak as a compromised machine, not
  as a compromised key.
- **A redeemed machine is attributed to whoever *redeems* it** — and to the minter only when the
  redemption was anonymous (`--machine-only`, or a raw `POST /enroll/machine` with no bearer
  token). So a leaked key does not merely add a machine you own: it adds a workspace member.
- **The key is exposed by the command that redeems it.** `cadre login --key <key>` puts it in the
  recipient's argv and shell history, and it is in the minting terminal's scrollback. Nothing in
  this flow can retract those; a short `--ttl` and a `revoke` are what bound the damage.
- **It travels in a request body, so it needs TLS.** `POST /enroll/machine` is unauthenticated by
  design — the key *is* the credential — so on an `http://` relay anyone on the path can read it
  and redeem it first. The compose stack terminates TLS in front of the relay and publishes no
  plaintext port (see [TLS](#tls)); the dev override deliberately does publish one, so do not
  hand out keys against a relay you started with it.
