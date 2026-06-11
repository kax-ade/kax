# CADRE self-host stack

Four services: `relay` (auth + registry + signaling), `postgres`, `redis`
(used from Phase 0c), and `coturn` (idle until Phase 4).

The relay consumes `REDIS_URL` for cross-node presence and room fan-out via the
socket.io Redis adapter, and degrades to single-node in-memory presence when unset.

## Run

1. `cp .env.example .env` and fill in real values. Generate the admin keypair
   and print its public key:
   `node -e "const n=require('tweetnacl');const k=n.sign.keyPair();console.log('pub:',Buffer.from(k.publicKey).toString('base64'));console.log('sec:',Buffer.from(k.secretKey).toString('base64'))"`
   Keep the secret key safe — it is your admin identity.
2. `docker compose up -d --build`
3. Relay: `http://<host>:8787` · Postgres bound to `127.0.0.1:5432` for local
   tooling · coturn idles until Phase 4.

Migrations run automatically on relay start (`prisma migrate deploy`).

## Development

Create/evolve the Prisma migration against the compose Postgres:

```
docker compose up -d postgres
DATABASE_URL=postgresql://cadre:<pw>@localhost:5432/cadre \
  pnpm --filter cadre-relay exec prisma migrate dev --name <name>
```

Commit the generated `packages/relay/prisma/migrations/`.

## Pairing a machine

On the admin's client: create a machine invite (`POST /invites`, kind
"machine", Bearer admin token). On the machine: `cadre pair http://<host>:8787 <code>`.
