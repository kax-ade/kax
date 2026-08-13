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

```
[relay] no web bundle at <path>; serving API only (/, /login, /device will 404)
```

and keeps serving the REST + socket API. That degradation is deliberate: an API-only
deployment is legitimate, and a missing bundle must never keep the relay from booting.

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
