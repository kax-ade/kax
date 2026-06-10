# Phase 0c — Relay-wide presence: design

Sub-project 3 of Phase 0 (see `2026-06-10-phase0-relay-overview.md`). Upgrades Phase 3a
presence (daemon-computed viewer lists from local attachments, self-declared userIds)
to relay-authenticated identities across machines, with the relay as the merge
authority and Redis as the backing store. Designed against the 0a/0b specs; depends on
0b's rooms (membership is the presence source).

**Scope guard:** no turn-lock-over-relay changes (3b semantics ride the encrypted
frames untouched), no approval-routing changes (3c likewise), no cursors/avatars UI
polish, no NAT/TURN (Phase 4).

## 1. Relay side — `PresenceTracker`

The relay already knows, per authenticated socket, which `session:<id>` rooms it is in
— and 0b's `RelayTransportClient` mirrors real viewing (`session.attach`/`detach`)
into room membership, so rooms are an honest viewing signal. Viewer identity is the
socket's verified principal, never self-declared.

On `session.join` / `session.leave` / disconnect, the tracker updates Redis:

- `presence:session:<id>` — hash of userId → connection count (multi-tab/device
  de-dupe; entry removed at zero),
- keys carry a TTL refreshed by socket heartbeats (crash guard: a dead relay node's
  viewers expire rather than ghost),
- changes publish on Redis pub/sub so every relay node converges.

The **socket.io Redis adapter** lands here too, making 0b's rooms and these presence
events work across multiple relay nodes — Redis's first real consumer, as the 0a spec
anticipated.

## 2. Event flow

On any viewer-set change the relay emits a `presence` event (the DESIGN.md §8 schema,
now relay-authenticated) to two audiences:

1. the `session:<id>` room — remote viewers see each other,
2. the owning machine's uplink — the daemon learns about remote viewers.

## 3. Merging with Phase 3a local presence

The daemon stays the authority for *local* viewers (3a attachment map); the relay is
the authority for *relay* viewers and the single merge point.

- **Daemon → relay:** the uplink sends `uplink.presence { sessionId, viewers }` deltas
  for local attachments (plaintext routing metadata, like session status; full
  snapshot on reconnect, idempotent).
- **Relay merges** relay-side + daemon-local viewers per session; each viewer entry
  gains `verified: boolean` — `true` for relay-authenticated principals, `false` for
  3a's self-declared local identities.
- **Daemon → local clients:** incoming relay `presence` is rebroadcast locally, so a
  local GUI sees remote viewers too. Loop guard: the daemon never uplinks viewers it
  learned from the relay; only its own attachment map flows up.

## 4. User online/offline

Cheap on top of the same tracker: a Redis set of online userIds (any authenticated
socket counts), surfaced as `user.online` / `user.offline` registry events and an
`online` flag on `GET /users`. This is the hook Phase 3e's async-approval fallback
needs ("is any human actively viewing?").

## 5. Protocol changes (`@cadre/protocol`)

- `presence` viewer entries gain optional `verified: boolean` (absent = legacy local).
- New schemas: `uplink.presence` (daemon → relay deltas), the relay presence event,
  and `user.online` / `user.offline` registry events. Zod-first, Phase 3 pattern.

## 6. Error handling

- Socket disconnect removes all of that socket's room memberships → presence
  recomputed (mirrors 3a's disconnect rule, relay-side).
- Redis unavailability degrades presence only: forwarding (0b) keeps working on a
  single node; presence events resume when Redis returns (TTL'd keys self-clean).
- De-dupe by userId across tabs/devices; counts never go negative (floor at removal).

## 7. Testing

- **Unit:** `PresenceTracker` with fake sockets + an in-memory Redis double
  (join/leave/disconnect, multi-tab de-dupe, TTL expiry, pub/sub fan-out); daemon
  merge + loop-guard logic with a fake uplink.
- **Live (`CADRE_LIVE_RELAY=1`, real Redis from the compose stack):** two
  authenticated clients attach to one session through the relay → both see a 2-viewer
  `verified: true` list; one detaches → 1 viewer; a local 3a viewer merges in with
  `verified: false`; user online/offline events fire on connect/disconnect.

## 8. Out of scope (0c)

Turn-lock and approval routing over relay (3b/3c semantics unchanged inside the
encrypted frames) · avatars/cursors UI polish · presence history/persistence ·
multi-relay-node deployment docs beyond enabling the Redis adapter · Phase 4.
