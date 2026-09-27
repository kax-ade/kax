# Phase 3R — Machine sharing: multi-human over relay

> Status: Designed · Date: 2026-06-11 · Completes Phase 3 (DESIGN.md §7) semantics over the
> Phase 0 relay transport. Depends on 0b (E2E forwarding) and 0c (relay presence).

A machine owner shares their machine with another enrolled relay user at a chosen role
(`collaborator` or `observer`). The sharee then gets the full 3a–3e experience remotely:
decrypt and view sessions, send attributed input, appear in verified presence, approve
permissions with audit identity — and observers are read-only, enforced by the daemon
against **relay-verified** identity.

**Scope guard:** per-machine shares only (the grant schema keeps per-session sharing open —
`KeyGrant.sessionId` already exists); CLI-only share surface (owner-side GUI sharing
deferred); no revocation (**a share is irrevocable in this phase** — explicit consequence,
see §7; the role can be adjusted via re-share, §4); no per-user scope keys (Phase 6); no
new auth.

## 1. Why the relay path is single-user today

Phase 3 (3a–3e) is built and works over the local WebSocket transport. Over the relay,
four structural gaps make it single-user:

1. **Keys:** the daemon grants scope keys only to the machine owner
   (`RelayForwarder.publishGrant`); no other user can decrypt anything.
2. **Rooms:** the relay denies `session.join`/`machine.join` to anyone but the owner
   (uniform deny in `live.ts`).
3. **Identity:** all relay clients are muxed into one daemon connection
   (`relay:<machineId>`) with a single identity slot — a second user's `client.hello`
   clobbers the first (breaks presence, attribution, turn-lock, approval audit).
4. **Replies:** `ctx.reply` events broadcast to the whole scope room instead of the
   requesting client (recorded 0b follow-up).

A fifth, smaller gap: `GET /machines/:id/keys` is owner-only, so a sharee could not fetch
their grants.

## 2. Identity model — relay-stamped sender (decided)

The relay already authenticates every socket (keypair challenge → JWT principal). It
**stamps the verified `senderUserId` onto each client→machine `relay.frame`**, overwriting
whatever the client set — spoofing is impossible by construction. The daemon demuxes
inbound frames per user and addresses replies to a specific user; the relay routes those
to the existing `user:<id>` room.

Alternatives considered and rejected for this phase:

- *Identity inside the ciphertext:* E2E-pure but self-asserted (any key-holder could
  impersonate anyone — makes observer enforcement decorative) and leaves reply fan-out
  broadcast. Strictly weaker than the chosen model plus the deferred frame-signature
  hardening (§7).
- *Per-user scope keys:* enables rotation-based revocation but reworks the whole 0b key
  model at N× encryption cost — that is the Phase 6 shape, layered on top of this design
  (the stamp and demux survive that migration unchanged).

The relay inherently knows which authenticated socket each frame arrives on; the stamp
adds no new metadata leak — it makes existing knowledge useful. Identity/routing stays
plaintext relay-verified metadata; session *content* stays inside 0b's encrypted frames
(the 0c posture).

## 3. Protocol additions (`@cadre/protocol`)

- `RelayFrame.senderUserId?: UserId` — plaintext; relay-stamped on client→machine frames;
  meaningless when set by clients (always overwritten).
- `RelayFrame.targetUserId?: UserId` — set by the daemon on reply frames; the relay routes
  such frames to `user:<targetUserId>` instead of broadcasting to the scope room.
- `ShareRole = "collaborator" | "observer"`.
- `MachineShare { machineId, userId, role }` + REST request/response schemas; the shares
  listing returned to the daemon includes each sharee's `publicKey` and `displayName`
  (relay-asserted, same posture as the owner lookup).
- `share` uplink-room event (relay → machine): notifies a running daemon of a new share so
  grants flow immediately.

## 4. Relay side (`cadre-relay`)

- **Share store:** new `Share` table (Prisma) + in-memory twin: unique `(machineId,
  userId)`, `role`, `createdAt`. No delete (revocation deferred).
- **REST:** `POST /machines/:id/shares` — owner-only, body `{ userId, role }`; validates
  the sharee exists; idempotent upsert. Re-sharing with a different role **updates the
  role** (the daemon picks it up on the pushed `share` event) — this is the only
  role-management surface in 3R; a dedicated revoke/manage surface is deferred (§7).
  `GET /machines/:id/shares` — owner or the machine itself; includes sharee `publicKey`
  + `displayName`.
- **Authorization widens from "owner" to "owner or sharee"** in exactly three places:
  `session.join` / `machine.join` room requests, and `GET /machines/:id/keys`. The uniform
  deny stays for everyone else.
- **Frame handling:** user→machine frames get `senderUserId` stamped (overwrite, always).
  Machine→client frames with `targetUserId` are emitted to `user:<id>` only; without it
  they broadcast to the scope room as today (broadcast events are unchanged).
- **Share push:** on share creation, emit the `share` event to `uplink:<machineId>`.

## 5. Daemon side (`cadred` / `RelayForwarder`)

- **Multi-user grants:** the forwarder maintains a grantee list — owner + sharees, fetched
  via `GET /machines/:id/shares` on connect and refreshed on the `share` event. Every
  machine/session key grant publishes once per grantee, boxed to that grantee's public key
  (generalizing the owner-only `publishGrant`). New sessions grant to all current
  grantees; a new share triggers (re)publication of all existing keys to the new sharee.
- **Per-user demux:** the single `identity` slot becomes `Map<userId, CallerIdentity>`,
  keyed by the frame's `senderUserId`. Each sender gets its own `ReplyContext`:
  `connectionId: relay:<machineId>:<userId>`, identity from the map, and `reply` sends
  frames with `targetUserId` set. Frames without `senderUserId` (old relay) fall back to
  the legacy single-slot behavior.
- **Roles:** the manager gains a machine-level default-role map
  (`setDefaultRole(userId, role)`), consulted by 3d's `effectiveRole` before its
  "collaborator" fallback. The forwarder feeds it from the shares list. Observer
  enforcement — rejecting `session.input` and `permission.decision` — happens daemon-side
  keyed off the relay-verified userId, reusing 3d's machinery and extending it where it is
  advisory-only today (exact extent confirmed at plan time against the manager code).
- Presence, turn-lock, and approval audit need no new mechanics: they already key off
  `ReplyContext` identity, which is now per-user and relay-verified.

## 6. CLI (`cadre`)

- `cadre users` — list enrolled relay users with online flags (0c `GET /users`).
- `cadre share <machineId> <userId> [--role collaborator|observer]` — default
  `collaborator`; owner credentials from the existing `cadre login` config.
- The sharee needs nothing new: the shared machine already appears in `GET /machines`
  (the registry is org-visible by design), and `cadre spawn --machine` plus the GUI
  machine picker work once room auth + grants flow.

## 7. Trust model and deferred hardening

**Trusted in this phase (same boundary as 0b):** the relay's `senderUserId` stamp, and the
relay-asserted sharee public keys in the shares listing. A malicious relay could
substitute identities or keys — accepted and documented, consistent with the existing
`senderPublicKey` follow-up.

**Deferred (recorded in deferred-followups):**

- Client **frame signatures** verified against keys pinned at share time — removes trust
  in the relay's stamp; additive to this design.
- **Per-user scope keys + rotation** — enables real revocation/unshare (Phase 6).
- **Share revocation** — without key rotation, removing a share stops *future* keys but
  cannot un-leak already-granted ones; honest revocation therefore waits for per-user
  keys. Until then a share is irrevocable (role can be adjusted via re-share, §4 — note a
  downgrade to observer is enforcement-only; the sharee still holds decryption keys).
  **Superseded (2026-09-25, issue #870):** revocation shipped before per-user keys, so a
  revocation now **rotates the shared scope keys**: the daemon replaces the machine key and
  every owned session key and re-seals them to the grantees that remain, publishing the new
  grants before it seals anything under the new keys. The revoked user holds no key to
  anything sealed afterwards. The relay also evicts them from `machine:`/`session:` rooms and
  presence, and the daemon closes their WebRTC channel. Per-user keys stay the Phase 6 shape
  (no re-seal fan-out, no key change for everybody else); nothing un-leaks what was sealed
  before the revocation.
- ~~**Owner-side GUI sharing** (machine picker affordance) and sharee-facing share
  visibility polish.~~ **Done (2026-06-12):** per-machine share panel in the desktop
  machine picker (owners list/upsert shares; non-owners get the uniform not-owner
  message) — see `2026-06-12-phase3r-gui-design.md`.
- **Registry visibility filtering** (`GET /machines` lists all machines to any enrolled
  user today; tightening to owned+shared is privacy polish).

## 8. Testing

- **Relay unit:** share store CRUD + uniqueness; room auth allows sharee, still denies
  strangers; `senderUserId` stamp overwrites a spoofed value; `targetUserId` frames reach
  only the target user's room; `GET /machines/:id/keys` serves sharees.
- **Daemon unit:** grants publish to owner + sharees (boxed correctly per grantee); a
  `share` event triggers key publication to the new sharee; two senders' hellos do not
  clobber each other; replies carry `targetUserId`; observer role wired into
  `effectiveRole` and writes rejected.
- **E2E (in-process, 0b `relay-e2e` style):** owner + sharee on one session through a real
  relay — sharee decrypts the transcript, both send with distinct attribution, both appear
  in verified presence, the sharee's `session.list` reply lands only on the sharee,
  observer-role input is rejected, and a permission decided by the sharee broadcasts with
  the sharee's identity.

## 9. Out of scope (3R)

Per-session shares (schema-ready, not built) · revocation/role changes (§7) · per-user
keys (Phase 6) · frame signatures (Phase 6) · GUI share surface · P2P (Phase 4) ·
multi-machine fan-out (Phase 5).
