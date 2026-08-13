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
DATABASE_URL=postgresql://cadre:<pw>@localhost:15433/cadre \
  pnpm --filter cadre-relay exec prisma migrate dev --name <name>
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
