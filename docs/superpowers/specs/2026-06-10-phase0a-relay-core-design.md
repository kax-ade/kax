# Phase 0a — Relay core: design

Sub-project 1 of Phase 0 (see `2026-06-10-phase0-relay-overview.md` for phase-level
decisions). Builds the `cadre-relay` service skeleton: identity, auth, enrollment, and
the machine/session registry — the foundation 0b (forwarding) and 0c (presence) attach to.

**Scope guard:** no session I/O (0b), no presence (0c), no SDP/TURN surface (Phase 4).

## 1. Package & stack

- `packages/relay` (existing stub manifest) becomes the service: **Fastify** (REST),
  **socket.io** (live connections), **Prisma + Postgres** (registry), **Redis**
  (provisioned now, first real consumer is 0c), `tweetnacl` (signatures),
  `@cadre/protocol` (all message/schema shapes — new schemas land there, Phase 3 pattern).
- Deployment: `docker-compose.yml` at the repo root (or `deploy/`) with four services:
  `relay`, `coturn` (config from the NAT spike runbook; idle until Phase 4), `postgres`,
  `redis`. One `.env` for secrets (DB password, bootstrap admin pubkey).
- The relay binds one port (default `8787`) for both REST and socket.io.

## 2. Identity & auth

Every principal — human or machine — is an **ed25519 keypair** (tweetnacl). The relay
stores public keys only.

**Tables (Prisma):**

| Table | Fields (essence) |
| --- | --- |
| `User` | `id`, `publicKey` (unique), `displayName`, `isAdmin`, `createdAt` |
| `Machine` | `id`, `publicKey` (unique), `name`, `ownerUserId → User`, `createdAt`, `lastSeenAt` |
| `Invite` | `code` (unique), `kind` (`user` \| `machine`), `createdByUserId`, `expiresAt`, `usedByPrincipalId?` |
| `Session` | `id` (vendor-agnostic session id), `machineId → Machine`, `class` (`app-managed` \| `human-started`), `encryptedMeta` (opaque blob), `status`, `updatedAt` |

**Challenge/response flow (REST):**

1. `POST /auth/challenge { publicKey }` → `{ challengeId, nonce }` (nonce random 32B,
   stored with a short TTL, single-use).
2. Client signs `nonce` with its private key.
3. `POST /auth/verify { challengeId, signature }` → verify against the stored pubkey →
   issue a **short-lived JWT** (HS256 with a relay-held secret from `.env`; claims:
   principal id, kind `user`/`machine`, expiry). Unknown pubkey → 401 (enroll first).
4. The token authenticates subsequent REST calls (`Authorization: Bearer`) and the
   socket.io handshake (`auth.token`). Expired token → re-run challenge (cheap, no UX).

No passwords, no OIDC (SaaS-deferred). Token lifetime ~1h; renewal is silent re-auth.

## 3. Enrollment

- **Bootstrap:** first boot reads `CADRE_BOOTSTRAP_ADMIN_PUBKEY` (env). If the users
  table is empty, that key becomes the admin user. No other unauthenticated write path
  exists.
- **Humans:** an admin calls `POST /invites { kind: "user" }` → invite code (short,
  QR-able as a `cadre-relay://enroll?code=...` URL). The invitee submits
  `POST /enroll/user { code, publicKey, displayName }` → user row created, code consumed.
- **Machines:** any logged-in human calls `POST /invites { kind: "machine" }` → pairing
  code. On the machine: `cadre pair <relay-url> <code>` generates (or reuses) the machine
  keypair, calls `POST /enroll/machine { code, publicKey, name }`, and persists
  `{ relayUrl, machineKeyPair }` into cadred's config. The inviting human becomes
  `ownerUserId`.
- Invites expire (default 15 min) and are single-use. Revocation in v1 = admin deletes
  the user/machine row (key rotation UX is a recorded deferred follow-up).

## 4. Registry & connection layer

**Daemon side (outbound-only, §9):** `cadred` gains a relay uplink — a socket.io client
that authenticates as its machine identity and:

- marks the machine online/offline (socket connect/disconnect; relay updates
  `lastSeenAt`),
- advertises the session list: on connect, a full snapshot; afterwards, lifecycle deltas
  (`session.lifecycle` events the daemon already emits internally). The relay upserts
  `Session` rows.

**Privacy split (Happy field-level model, §10):** routing identifiers (`machineId`,
`sessionId`, `class`, `status`) are plaintext — the relay routes by them. Human-readable
metadata (title, cwd, summary) travels and is stored as `encryptedMeta`, an opaque blob
encrypted client-side with a key the relay never holds (key distribution is 0b's E2E
work; in 0a the daemon MAY send `encryptedMeta` as a placeholder-encrypted blob — the
relay treats it as opaque bytes either way, so 0b changes no relay code).

**Client side:** clients (GUI/CLI) authenticate the same way and:

- `GET /machines` / `GET /machines/:id/sessions` — registry reads,
- subscribe over socket.io to registry-change events (`machine.online`,
  `machine.offline`, `session.upsert`, `session.removed`) for live UI updates.

No client↔daemon traffic flows through the relay in 0a — discovery only.

**New protocol schemas (`@cadre/protocol`):** relay REST request/response shapes, the
uplink advertisement messages, and the registry-change events; zod-first like Phase 3.

## 5. Error handling

- Auth failures are uniform 401s (no user-enumeration: unknown-key and bad-signature are
  indistinguishable to the caller).
- Single-use nonces + expiring invites close replay windows.
- Socket disconnects mark machines offline immediately; a reconnecting daemon re-sends
  the full session snapshot (idempotent upserts — the registry converges).
- The relay never trusts daemon-supplied machine identity beyond the authenticated
  socket's principal; a daemon can only advertise sessions for itself.

## 6. Testing

- **Schemas:** unit tests in `@cadre/protocol` (accept/reject), existing pattern.
- **Relay logic:** vitest; Fastify instance in-process (`app.inject`) with a fake data
  layer for unit tests of auth/enroll/registry flows (challenge replay, invite expiry,
  cross-machine advertisement rejection).
- **Live integration (opt-in, `CADRE_LIVE_RELAY=1`):** against real Postgres/Redis from
  the compose file: bootstrap → invite → enroll user → pair machine → daemon uplink
  connects → sessions advertised → client sees registry + live events. Mirrors the
  `CADRE_LIVE_ADAPTER` convention.
- **Daemon uplink:** unit-tested with a fake socket; one end-to-end case rides the live
  integration test.

## 7. Out of scope (0a)

Ciphertext forwarding & `@cadre/transport` relay mode (0b) · presence (0c) · SDP/ICE +
TURN credential minting (Phase 4; coturn container ships but idles) · OIDC (SaaS) ·
key rotation/revocation UX (deferred follow-up) · rate limiting beyond
fastify-rate-limit defaults on auth/enroll endpoints.
