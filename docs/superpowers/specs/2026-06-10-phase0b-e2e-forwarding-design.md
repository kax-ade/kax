# Phase 0b — E2E forwarding + transport integration: design

Sub-project 2 of Phase 0 (see `2026-06-10-phase0-relay-overview.md`). Adds the interim
data path (Happy model, locked 2026-06-10): the relay forwards E2E-encrypted session
frames between daemons and remote clients — remote access works the day this ships,
and the relay sees only ciphertext. Designed against the 0a spec/plan contracts
(`2026-06-10-phase0a-relay-core-design.md`); 0a is implemented in parallel, so small
touch-ups here are acceptable if 0a deviates.

**Scope guard:** no presence (0c), no SDP/TURN/WebRTC (Phase 4), no multi-user key
grants (Phase 3 roles — the mechanism ships, the grant list stays owner-only).

## 1. `@cadre/crypto` — new leaf package

Wraps `tweetnacl` + `ed2curve` (tweetnacl alone cannot convert signing keys to box
keys). Browser-safe; imported by daemon, transport, relay, CLI, and the GUI.

- ed25519 keypair generation (the 0a identity keys),
- ed25519 → curve25519 conversion (both public and secret keys),
- `secretbox` seal/open (symmetric), `box` seal/open (asymmetric),
- base64 codecs, random key/nonce generation.

0a's `relay/src/crypto.ts` helpers and the `cadre pair` keygen adopt this package as
part of 0b (mechanical refactor, no behavior change).

## 2. Keys

Two tiers, both random symmetric keys generated daemon-side; the relay never holds a
decryption key.

| Key | Created | Encrypts |
| --- | --- | --- |
| **Machine channel key** (one per machine) | at uplink start | machine-scope frames: `session.list`, `session.list.result`, `session.spawn` |
| **Per-session key** (one per session) | on session start | session-scope frames: `session.event`, `session.input`, `permission.decision`, `session.attach`/`detach`, `session.lifecycle` — plus the registry `encryptedMeta` blob (0a's placeholder becomes real encryption; relay code unchanged, as 0a promised) |

**Distribution — boxed key grants.** The daemon boxes each key (nacl `box`: machine's
converted secret key → grantee's converted public key) and publishes a grant over its
uplink:

```jsonc
{ "scope": "machine" | "session", "machineId": "…", "sessionId": "…",
  "granteeUserId": "…", "boxedKey": "…", "nonce": "…" }
```

The relay upserts grants into a `KeyGrant` table (Prisma) and serves them via REST
(`GET /machines/:id/keys`, owner-authorized) and live `key.grant` events. In 0b the
grant list is exactly the machine's `ownerUserId`; Phase 3 roles widen it without
changing the mechanism. Keys live in daemon memory; on reconnect the daemon
republishes grants alongside the 0a session snapshot (idempotent upserts).

## 3. The envelope

All forwarded traffic is one `@cadre/protocol` schema (zod-first, Phase 3 pattern):

```jsonc
{ "type": "relay.frame", "scope": "machine" | "session",
  "machineId": "…", "sessionId": "…",   // sessionId only when scope=session — plaintext routing
  "nonce": "…", "ciphertext": "…" }      // secretbox(encodeFrame(msg), key) — opaque to the relay
```

The plaintext payload inside the box is the existing `@cadre/transport` frame encoding
of `ClientCommandMsg` / `DaemonEventMsg`. The relay zod-validates the envelope, checks
room membership, and forwards bytes: it can route; it cannot read.

## 4. Rooms & forwarding (relay)

- Client sockets (authenticated per 0a) request `machine.join { machineId }` /
  `session.join { sessionId }`; the relay authorizes (0b rule: principal must be the
  machine's owner) and joins them to `machine:<id>` / `session:<id>` rooms.
  `session.leave` exits a room.
- Daemon → relay envelopes broadcast to the matching room; client → relay envelopes
  are forwarded only to that machine's uplink socket (addressed, never broadcast).
- Scoped rooms + addressed forwarding is the NAT-spike lesson ("blind-broadcast
  signaling is a hazard") applied to the data path; room membership is also what 0c
  presence reads.

## 5. Daemon side — `RelayForwarder`

Extends the 0a `RelayUplink`: a bridge between the uplink socket and the same
structural `SessionHost` interface the local `TransportServer` wraps.

- `host.onEvent` → classify scope (machine vs session) → encrypt with the right key →
  emit envelope upstream.
- Incoming envelope → decrypt → `decodeClientFrame` (the existing zero-trust codec;
  `null` = drop) → `host.handle`.
- **Key manager:** creates the machine channel key at uplink start and a session key
  on each `session created` lifecycle; boxes grants to the owner and publishes them.

## 6. Client side — `RelayTransportClient`

Lives in `@cadre/transport`, same interface as `TransportClient`
(`connect`/`send`/`onEvent`/`close`) so CLI and GUI swap it in without touching
session logic. Internally:

1. REST challenge/response (0a) → JWT → socket.io connect (`auth.token`).
2. `machine.join`; fetch key grants; open boxes with the user's secret key.
3. `send(cmd)`: encode → encrypt under the right key → envelope → socket.
4. Inbound envelope: decrypt → `decodeDaemonFrame` → dispatch (drop on `null` or
   missing key).
5. **Room mirroring:** its own `session.attach` / `session.detach` commands also drive
   `session.join` / `session.leave`, so relay room membership always matches what the
   client actually views — the interface stays unchanged and 0c gets presence for free.

## 7. User identity onboarding (gap 0a left open)

Humans have no keypair on disk after 0a. 0b adds:

- **CLI:** `cadre login <relay-url> --code <invite>` — generates the user keypair,
  enrolls via 0a `POST /enroll/user`, persists `~/.cadre/user.json`
  (`{ relayUrl, userId, publicKey, secretKey, displayName }`).
- **CLI relay mode:** existing commands accept `--machine <machineId>` to connect via
  the relay from `user.json` instead of the local WS URL.
- **GUI:** a relay settings view (relay URL + invite code → keygen, stored in app
  data) — the GUI equivalent of `cadre login`.

## 8. GUI — machine picker

Fed by 0a registry reads (`GET /machines`, `GET /machines/:id/sessions`) + live
registry events; decrypts each session's `encryptedMeta` with granted session keys for
human-readable titles. Picking a remote machine constructs a `RelayTransportClient`;
every existing session view (mirror, takeover, approvals) works unchanged on top of it.

## 9. Error handling

- Undecryptable / malformed envelopes are dropped, never thrown (wire = zero-trust
  boundary, same convention as `frame.ts`).
- Unauthorized `machine.join` / `session.join` → uniform deny (no enumeration).
- Frame arrives before its key grant → drop + one-shot grant re-fetch.
- Relay restart: socket.io auto-reconnect on both legs; the daemon re-runs snapshot +
  grant republish; the client re-joins its rooms and re-fetches grants.

## 10. Testing

- **Unit:** crypto round-trips (box/secretbox, ed2curve conversion) in
  `@cadre/crypto`; envelope schema accept/reject in `@cadre/protocol`;
  `RelayForwarder` with a fake socket + fake host; `RelayTransportClient` against an
  in-process socket.io server; relay room authorization (owner vs non-owner).
- **Live (`CADRE_LIVE_RELAY=1`):** full path — pair machine → login user → spawn via
  relay → `session.input` → `session.event` round-trip; assert the relay only ever
  handles `relay.frame` envelopes (no plaintext session content server-side).
- **GUI:** manual dev-run against the compose stack.

## 11. Out of scope (0b)

Presence (0c) · multi-user key grants and roles (Phase 3 over relay) · WebRTC/SDP/TURN
(Phase 4 — this forwarding path is what Phase 4 demotes to fallback) · key
rotation/revocation UX (deferred follow-up, with 0a's) · offline frame buffering (a
disconnected daemon simply isn't reachable; the registry says so).
