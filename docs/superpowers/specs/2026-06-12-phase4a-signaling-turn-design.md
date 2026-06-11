# Phase 4a — Signaling surface + TURN provisioning

> Status: Designed · Date: 2026-06-12 · DESIGN.md §5, §9 · Phase 4 sub-phase 1 of 3.
> Overview: `2026-06-12-phase4-p2p-overview.md`. Depends on Phase 0 (relay).

The control plane the WebRTC data path (4b) needs: a relay surface to broker SDP/ICE
between a client and a daemon, and a way to hand both peers STUN/TURN servers (with
**ephemeral** TURN credentials). **No data-path change in 4a** — nothing yet creates a
peer connection; this sub-phase only adds the schemas, the relay surface, and the coturn
deployment, all CI-testable without WebRTC.

## 1. Design principle — signaling is just another routed envelope

The relay already routes `relay.frame` between a user and the owning machine, with
relay-stamped `senderUserId` (client→machine) and daemon-set `targetUserId`
(machine→client, routed to `user:<id>`). Signaling reuses that exact pattern: a
`relay.signal` envelope routed identically. The relay never interprets the SDP/ICE — it is
opaque routing payload, same posture as a frame's ciphertext (though signaling is
plaintext: SDP/ICE are routing metadata, not session content, like presence and registry).

This makes the relay `signal` handler a near-copy of the `frame` handler and inherits 3R's
spoof-proofing (the relay overwrites `senderUserId`) and the NAT-spike "scope to one
peer-pair, never blind-broadcast" lesson for free.

## 2. Protocol additions (`@cadre/protocol`, new `signaling.ts`)

```ts
// SDP/ICE bodies — kind-tagged. ICE fields bridge node-datachannel
// (candidate + mid) and the browser RTCIceCandidateInit shape.
export const SignalOffer  = z.object({ kind: z.literal("offer"),  sdp: z.string().min(1) });
export const SignalAnswer = z.object({ kind: z.literal("answer"), sdp: z.string().min(1) });
export const SignalIce    = z.object({
  kind: z.literal("ice"),
  candidate: z.string(),                                   // "" allowed = end-of-candidates
  sdpMid: z.string().optional(),
  sdpMLineIndex: z.number().int().nonnegative().optional(),
});
export const SignalBody = z.discriminatedUnion("kind", [SignalOffer, SignalAnswer, SignalIce]);

/** Routed like RelayFrame: pair-scoped, relay-stamped sender, daemon-targeted reply. */
export const SignalMessage = z.object({
  type: z.literal("relay.signal"),
  machineId: MachineId,
  peerId: z.string().min(1),        // per-connection id chosen by the offering client
  senderUserId: UserId.optional(),  // relay-stamped on client->machine (always overwritten)
  targetUserId: UserId.optional(),  // daemon-set on machine->client; relay routes to user:<id>
  relayOnly: z.boolean().optional(), // 4c privacy mode hint; carried now, honored in 4c
  body: SignalBody,
});

// ICE servers (REST GET /ice-servers)
export const IceServer = z.object({
  urls: z.array(z.string().min(1)),
  username: z.string().optional(),
  credential: z.string().optional(),
});
export const IceServersResponse = z.object({
  iceServers: z.array(IceServer),
  ttlSeconds: z.number().int().positive(),
});
```

`peerId` lets a client run/restart a connection attempt without colliding with a previous
one (the single-use-PeerConnection lesson: a new attempt is a new `peerId`). `relayOnly`
is defined here so the wire shape is stable; 4c is where the daemon/client honor it.

Exported from `index.ts` (new `export * from "./signaling.js"`).

## 3. Relay side (`cadre-relay`)

### 3.1 `signal` socket forward (`live.ts`)

A `socket.on("signal", …)` in **both** principal branches, mirroring `frame`:

- **User → machine.** Parse `SignalMessage`; require `socket.rooms.has("machine:"+machineId)`
  (drop otherwise — same authorization as a machine-scoped frame: owner or sharee, already
  enforced at `machine.join`). Emit to `uplink:<machineId>` with `senderUserId` stamped to
  the authenticated `principal.id` (overwrite) and `targetUserId` stripped.
- **Machine → client.** Parse; require `parsed.machineId === principal.id`. Signaling from a
  machine is always a reply to a specific offerer, so require `targetUserId` and emit to
  `user:<targetUserId>` only. No broadcast path (there is no "all viewers" SDP).

Plaintext, like presence/registry — SDP/ICE are routing metadata, not session content.

### 3.2 `GET /ice-servers` (REST, `app.ts`)

Auth required (any principal — both clients and daemons fetch it). Returns
`IceServersResponse`:

- Always include the STUN url if `STUN_URL` is set.
- If `TURN_SECRET` **and** `TURN_URL` are set, append a TURN server with an **ephemeral
  coturn `use-auth-secret` credential**: `username = <unixExpiry>:<principalId>`,
  `credential = base64(HMAC_SHA1(TURN_SECRET, username))`, `ttlSeconds = TURN_TTL_SECONDS`
  (default 3600). Include `TURN_TLS_URL` (turns:) in the same server entry's `urls` when set
  (TURN-over-TLS:443 for UDP-blocked networks — NAT-spike residual item).
- Unconfigured → STUN-only (or empty `iceServers`) so dev/self-host without coturn still
  works; the data path then uses the socket.io floor (4b).

The credential math is a pure helper `turnCredential(secret, principalId, ttlSeconds, nowMs)`
→ `{ username, credential, expiresAt }`, unit-tested independently of Fastify.

Config (env, read in `index.ts`/`server.ts` and threaded into `AppDeps`):
`STUN_URL`, `TURN_URL`, `TURN_TLS_URL`, `TURN_SECRET`, `TURN_TTL_SECONDS`.

## 4. Deploy (`deploy/`)

- **`coturn/turnserver.conf`:** replace the placeholder `lt-cred-mech` + `user=` with
  `use-auth-secret` (the static secret is injected at runtime, not committed — see compose).
  Keep `realm=cadre`, `fingerprint`, `min-port=49160`/`max-port=49200`, `no-cli`. Add a
  commented TLS block (`tls-listening-port=5349`, `cert=`, `pkey=`, with a note that 443 +
  real certs are the UDP-blocked-network answer) and keep the `external-ip=PUBLIC/PRIVATE`
  cloud-NAT note.
- **`docker-compose.yml`:** un-idle coturn — append `--static-auth-secret=${TURN_SECRET}`
  (and `--external-ip` when set) via the coturn `command`, so the secret comes from `.env`
  and the committed conf stays secret-free. Pass `STUN_URL`/`TURN_URL`/`TURN_TLS_URL`/
  `TURN_SECRET`/`TURN_TTL_SECONDS` into the `relay` service environment.
- **`.env.example` + `README.md`:** document generating `TURN_SECRET`
  (`openssl rand -hex 32`), the STUN/TURN URLs (`stun:<host>:3478`, `turn:<host>:3478`,
  optional `turns:<host>:5349`), the relay port range, `external-ip` for cloud 1:1 NAT, and
  that coturn is now active (no longer "idle until Phase 4").

## 5. Testing

- **Protocol unit:** `SignalMessage`/`SignalBody`/`IceServer`/`IceServersResponse` round-trip
  each variant; reject malformed (bad `kind`, empty sdp, non-numeric ttl).
- **Relay unit — `turnCredential`:** username shape `<expiry>:<id>`, HMAC matches an
  independent computation, `expiresAt = now + ttl`.
- **Relay unit — `GET /ice-servers`:** 401 unauthenticated; STUN-only when TURN unset; full
  STUN+TURN (with valid ephemeral cred + ttl) when configured; TLS url included when set.
- **Relay unit — `signal` forward:** user→machine stamps `senderUserId` (overwrites a
  spoofed value), routes to `uplink:<machineId>`, strips `targetUserId`; unauthorized sender
  (not joined to the machine room) is dropped; machine→client with `targetUserId` reaches
  only that user's room; cross-machine (`machineId !== principal.id`) dropped. Same harness
  style as the existing `sharing`/`forwarding` relay tests.

## 6. Out of scope (4a)

Creating any `RTCPeerConnection` or data channel (4b) · honoring `relayOnly` (4c) · ICE
restart/reconnect (4c) · candidate-pair telemetry (4c). 4a ships the surface; nothing
consumes it for a real peer until 4b.
