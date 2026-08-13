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

### The browser UI

`relay.Dockerfile` builds `@cadre/relay-web` into `packages/relay/dist/web`, which is
where `WEB_ROOT` defaults to, so the image serves `/`, `/login`, `/register`, `/verify`
and the `cadre login` device page at `/device`.

`@cadre/relay-web` is not a dependency of `cadre-relay` — the bundle is an artifact the
relay serves, not something it imports — so it has to be named explicitly in the image's
`pnpm --filter` arguments. Drop it from those filters (or point `WEB_ROOT` at a directory
that does not exist) and the relay logs

```json
{"level":40,"msg":"no web bundle at <path>; serving API only (/, /login, /device will 404)"}
```

and keeps serving the REST + socket API. That degradation is deliberate: an API-only
deployment is legitimate, and a missing bundle must never keep the relay from booting.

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
410. Register a user, create a workspace, mint an auth key, then enroll:

```
curl -X POST http://<host>:8787/auth/register -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"<pw>","displayName":"You"}'
TOKEN=$(curl -sS -X POST http://<host>:8787/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"<pw>"}' | jq -r .token)
WSID=$(curl -sS -X POST http://<host>:8787/workspaces -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"name":"Dev"}' | jq -r .workspaceId)
curl -sS -X POST "http://<host>:8787/workspaces/$WSID/auth-keys" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"dev-machine","role":"admin","maxUses":0,"ttlSeconds":2592000}'
```

Then on the machine (`maxUses: 0` means unlimited uses):

```
cadre login http://<host>:8787 --key <authKey> [--name <machine-name>]
```
