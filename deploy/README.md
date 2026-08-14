# CADRE self-host stack

Four services: `relay` (auth + registry + signaling + TURN credentials),
`postgres`, `redis` (used from Phase 0c), and `coturn` (active in Phase 4).

The relay consumes `REDIS_URL` for cross-node presence and room fan-out via the
socket.io Redis adapter, and degrades to single-node in-memory presence when unset.

## Run

1. `cp .env.example .env` and fill in real values. Generate the admin keypair
   and print its public key:
   `node -e "const n=require('tweetnacl');const k=n.sign.keyPair();console.log('pub:',Buffer.from(k.publicKey).toString('base64'));console.log('sec:',Buffer.from(k.secretKey).toString('base64'))"`
   Keep the secret key safe - it is your admin identity.
2. `docker compose up -d --build`
3. Relay: `http://<host>:8787`; Postgres bound to `127.0.0.1:15433` for local
   tooling (5432 is often taken by a native Postgres); coturn serves STUN/TURN
   for Phase 4 signaling.

Migrations run automatically on relay start (`prisma migrate deploy`).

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

Always required: `RELAY_JWT_SECRET` (≥ 32 chars), `DATABASE_URL`, `WEB_BASE_URL`.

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

## Pairing a machine

Machine invites were replaced by workspace auth keys — `POST /invites` now returns
410. Sign in as a human, make a workspace once, then mint a key per machine:

```
cadre login http://<host>:8787              # device flow; writes ~/.cadre/user.json
cadre workspaces create Dev                 # once per workspace
cadre invite --name dev-machine             # once per machine
```

Name the key (`--name`) if you want to be able to find it again: revocation is by key id, and
`cadre invite list` is where you look one up.

`cadre invite` prints the two lines the machine's owner runs, in this order:

```
cadre login http://<host>:8787                                        # sign in as a human
cadre login http://<host>:8787 --key <authKey> --name <machine-name>  # redeem the key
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
- **It travels in a request body, so it needs TLS.** `POST /enroll/machine` accepts an
  unauthenticated request by design — the key *is* the credential for the machine half — so on an
  `http://` relay anyone on the path can read it and redeem it first. The compose stack listens on
  plain `:8787` for local use; put a TLS terminator in front of any relay you hand keys out for.
