# Phase 3a — Identity + Presence + Attribution

> Status: Design · Date: 2026-06-09 · Implements the first subsystem of Phase 3
> (Multi-Human, DESIGN.md §7) and builds the `presence` / `user_message` parts of the
> `presence` / `turn.*` schemas designed-but-unbuilt in DESIGN.md §8.
> Parent decomposition: [phase3-multihuman-overview](./2026-06-09-phase3-multihuman-overview.md).

## Goal

The bedrock multi-human capability: know **who is connected**, **who is viewing each
session**, and **who said what**. Built additively on top of the current single-daemon local
WebSocket transport (multiple clients connect to one daemon), with **no new authentication**.
The code is single-user-correct today; 3a adds layers only — no rework of existing attribution.

## Scope

**In scope:** connect-time identity (`client.hello`), per-session presence (attach/detach +
disconnect), attributed user messages (`user_message` event), and the client/CLI surfaces to
send identity and render presence + attribution.

**Out of scope (later Phase 3 subsystems):** turn-lock (3b), multi-viewer approval routing +
audit (3c), roles (3d), async approval fallback (3e). Per-session event *routing* is also out
of scope (see §Routing) — 3a keeps the existing broadcast-to-all model.

## Locked decisions

| Decision | Choice | Rationale |
| --- | --- | --- |
| Agent input | **Raw text, unchanged** | Attribution is a client-render concern; the model keeps seeing clean text. The daemon send path is structured so an optional name-prefix mode can be enabled later without a protocol change. |
| Attribution carrier | **New seq'd `user_message` event kind** | Flows through the existing bounded replay buffer, so late-joiners replay who-said-what in order with no special-casing. |
| Presence lifetime | **Ephemeral snapshot** | Presence is live state, not transcript history — sent on change and on attach, never written to the replay buffer. |
| Presence de-dup | **By `userId`** | Same person in multiple tabs/devices shows as one viewer. |
| Detach signal | **New `session.detach` command** | Closing one tab must update presence without tearing down the whole connection. |
| Event routing | **Keep broadcast-to-all; filter client-side** | The attachment map is used only to compute presence; per-session routing is a separate concern (3c / Phase 5). |
| Authentication | **None in 3a** | Interim client-asserted identity; superseded by the relay's real user system (see below). |

### Flagged: interim identity, superseded by the relay

3a identity is **client-asserted and unauthenticated** — the client picks its own `userId` and
`name` and sends them in `client.hello`. The daemon trusts them. This is deliberate and
temporary. A **real user/account system** (authoritative identity, persisted display names,
authentication/authorization) is owned by the **relay** in a later phase (Phase 0 foundation /
Phase 6 hardening) and will supersede this mechanism. 3a must not bake in assumptions that block
that migration: identity is carried per-connection, not persisted server-side, and names are
display-only.

## Current state (verified 2026-06-09)

- **Protocol:** no `presence` / `turn.*` schemas. `SessionInput`, `PermissionDecision`,
  `SessionTakeover` carry `userId`. `SessionSummary` has no presence fields. `EventKind` =
  `assistant_text | tool_call | tool_result | permission_request | status | error |
  transcript_line`. No `client.hello`.
- **Transport:** server broadcasts every daemon event to all connected sockets; no
  per-connection identity / no socket→user map. `ReplyContext` carries only `reply(event)`.
- **Daemon:** `session.input` receives `userId` but drops it before forwarding text to the
  agent; events are emitted unattributed.
- **Client:** self-assigns a random `userId` (`gui-xxxxxx`) persisted to localStorage settings;
  single connection; no presence/attribution UI.
- **CLI:** passes a caller-supplied `userId` on input/decision.

Net: nothing has drifted from the parent overview's claims; 3a is purely additive.

## Architecture

### 1. Identity (connect-time)

- New command `client.hello { userId, name }`, sent **once on connect, before any other
  command**.
- The transport keeps a per-socket identity map: `socket → { userId, name }`. The daemon reads
  it via an extended `ReplyContext` (add a caller-identity field) rather than threading
  `userId` through every command handler.
- Existing `userId` fields on `session.input` / `permission.decision` / `session.takeover`
  remain (the CLI still supplies them). When present, they are expected to match the hello
  identity; the server does **not** validate or reject mismatches in 3a.

### 2. Presence

- The transport tracks per-`(socket, session)` attachments:
  - `session.attach` → add the attachment.
  - `session.detach` (new) → remove the attachment.
  - socket disconnect → remove **all** attachments for that socket.
- On any change to a session's attachment set, the daemon recomputes the viewer list and emits
  `presence { sessionId, viewers: [{ userId, name }] }`. Also emitted once to a socket right
  after its `session.attach`.
- `viewers` is **de-duplicated by `userId`** (one person, one entry, regardless of tab/device
  count).
- `presence` events are **ephemeral**: broadcast like other events but **never** added to the
  per-session replay buffer. A reconnecting/late client receives the current snapshot on attach.

### 3. Attribution

- On `session.input`, the daemon:
  1. Resolves the sender identity (`{ userId, name }`) from the connection / command.
  2. Emits a **new `user_message` event** `{ kind: "user_message", data: { userId, name, text } }`
     with the next per-session `seq`, **before** forwarding to the agent.
  3. Forwards the **raw `text`** (unchanged) to the agent via the adapter.
- Because `user_message` carries a `seq`, it is appended to the existing bounded replay buffer,
  so `session.attach { fromSeq }` replays attributed user messages in correct interleaved order
  with assistant/tool events.
- The send path is structured so an **optional name-prefix mode** (prepend `"<name>: "` to the
  text sent to the agent) can be toggled on later without protocol changes.

### 4. Routing (unchanged)

Keep the existing broadcast-to-all delivery; clients filter by `sessionId`. `presence` and
`user_message` ride the same broadcast. The attachment map is used **only** to compute presence.
Per-session event routing (deliver events only to attached viewers) is deferred to 3c (approval
routing) / Phase 5 (multi-machine), where it actually matters.

## Protocol surface (added)

```jsonc
// Client → Daemon (commands)
{ "type": "client.hello", "userId": "…", "name": "…" }   // once, on connect
{ "type": "session.detach", "sessionId": "…" }           // stop viewing (e.g. tab close)

// Daemon → Client (events)
{ "type": "presence", "sessionId": "…",
  "viewers": [ { "userId": "…", "name": "…" } ] }         // ephemeral; not replayed

// New EventKind value, carried in the existing session.event envelope:
{ "type": "session.event", "sessionId": "…", "seq": 1424, "ts": "…",
  "event": { "kind": "user_message",
             "data": { "userId": "…", "name": "…", "text": "…" } } }
```

- `SessionSummary` is **unchanged**.
- Added as Zod schemas in `@cadre/protocol`; `EventKind` gains `user_message`.

## Component changes

- **`@cadre/protocol`:** add `ClientHello`, `SessionDetach` command schemas; add `Presence`
  event schema; add `user_message` to `EventKind` and a `UserMessageData` schema.
- **`@cadre/transport`:** per-socket identity map populated by `client.hello`; per-`(socket,
  session)` attachment tracking driven by `session.attach` / `session.detach` / disconnect;
  extend `ReplyContext` with caller identity; expose attachment-change notifications to the host
  (daemon) so it can recompute presence.
- **`cadred`:** on `session.input`, emit the seq'd `user_message` event before forwarding raw
  text; compute + emit `presence` on attachment changes (de-duped by `userId`); keep `presence`
  out of the replay buffer.
- **`@cadre/client`:** persist `name` alongside `userId` in settings (default to OS username,
  fallback to `userId`); editable settings field; send `client.hello` on connect and
  `session.detach` on tab close; render viewer avatars/initials per session and sender badges on
  `user_message` transcript lines.
- **`cadre` CLI:** `--name` flag (fallback `os.userInfo().username`); send `client.hello` on
  connect. No presence/badge UI.

## Error handling & edge cases

- **Missing/late `client.hello`:** if a command arrives before `hello`, fall back to a derived
  identity (e.g. the supplied `userId` or an anonymous placeholder) so the session still
  functions; identity simply shows as un-named until `hello` lands.
- **Multiple tabs / devices, same `userId`:** counted once in `viewers` (de-dup); presence drops
  the user only when the **last** of their attachments closes.
- **Detach without prior attach / double detach:** idempotent no-op.
- **Disconnect mid-session:** all of the socket's attachments removed; presence recomputed for
  each affected session.
- **`userId` mismatch between `hello` and a later command:** not validated in 3a (interim
  trust); the relay user system will enforce this later.

## Testing

Engine-level end-to-end (two in-process clients against one real in-process daemon), mirroring
the existing Phase 1b/2 end-to-end style:

1. Both clients `client.hello` with distinct identities, then `session.attach` the same session.
2. Assert both receive `presence` listing **2 de-duped viewers**.
3. One client `session.input`; assert **both** receive an ordered `user_message` event with the
   correct `{ userId, name, text }` and that it appears in `fromSeq` replay for a third
   late-attaching client.
4. Same user attaches a second connection → presence still lists that user **once**.
5. One client `session.detach` → presence drops to 1 viewer.
6. Socket disconnect → attachments cleaned up; presence recomputed.

## Dependencies

- Runs entirely over the **current local WebSocket transport**; no relay required.
- Nothing in 3a blocks on P2P (Phase 4). Cross-machine presence and trustworthy identity arrive
  with the relay + multi-machine (Phases 0/5/6), which supersede the interim identity here.

## Open questions (settle during implementation)

- Exact client UI treatment for viewer avatars (initials vs. color chips) and sender badges —
  cosmetic, decide in the plan/implementation.
- Whether the CLI should surface presence at all (lean: no, line-oriented only).
