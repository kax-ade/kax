# The relay's raw-WebSocket protocol (`/relay/v1`)

**Status:** normative for `packages/relay`'s raw ingress as of the dual-stack slice of
[architecture §8.3](./superpowers/specs/2026-08-14-go-services-migration-architecture.md).
**Audience:** anyone writing a client or a server for this seam in another language — the Go relay
of §9 in particular. Everything needed to write a working client is here; nothing in it requires
reading TypeScript.

> **Read this alongside
> [the first independent implementation's findings](./superpowers/notes/2026-08-15-go-relay-protocol-findings.md).**
> The Go relay of §9 was written from this document and then driven by the TypeScript relay's own
> clients, then reviewed by a second model. Fifteen places where this document is ambiguous,
> silent or wrong came out of that, eight of which change observable behaviour between two
> conforming implementations — including two that change *where a message goes* (§4.1 does not say
> `sessionId` is required when `scope` is `session`, and nothing says a `null` optional member is
> invalid rather than absent). The edits are ranked at the end of that note and are **not yet
> applied here**.

The relay serves **two** ingresses concurrently, on distinct paths, carrying the same semantics:

| | path | framing |
|---|---|---|
| socket.io (existing) | `/socket.io/` | socket.io v4 / engine.io |
| raw WebSocket (this document) | `/relay/v1` | one JSON object per text message |

Both are driven by the same authorization core, so a client's rooms, verdicts and delivered events
do not depend on which path it chose. Nothing about socket.io changes; it is retired only after
adoption, on a dated deadline (§8.3).

---

## 1. Connecting

Open a WebSocket to `wss://<relay>/relay/v1`. No subprotocol is negotiated and no query parameters
are read.

**The token does not go in the URL.** Query strings land in access logs, proxy logs and
`Referer` headers; the credential goes in the first message instead (§2).

The connection is **unauthenticated** until the relay answers `ready`. It is closed with `4408` if
no `hello` arrives within **10 seconds**.

## 2. The envelope

One WebSocket **text** message carries exactly one UTF-8 JSON **object**:

```json
{ "type": "room", "id": "7", "data": { "type": "session.join", "sessionId": "s-1" } }
```

| field | required | type | meaning |
|---|---|---|---|
| `type` | yes | non-empty string | the discriminant |
| `id` | no | string, ≤ 64 chars | correlation id; echoed on the reply |
| `data` | no | any JSON | the payload, shape determined by `type` |

Rules:

- A message that is not valid JSON, is not an object (an array counts as not an object), has no
  `type`, has a non-string `id`, or has an `id` longer than 64 characters is **ignored**. It does
  not close the connection. The single exception is the *first* message, which must be a well-formed
  `hello` (§3).
- An **unknown `type` is ignored**, never refused. The protocol grows additively (architecture
  §2.2), and a client speaking a newer relay's vocabulary must not be disconnected for it.
- A malformed **payload** — a `data` that fails the schema for its `type` — is dropped silently.
  This matches socket.io exactly, where the same `safeParse` drops it.
- **Binary messages are refused** with close `4400`. See §7.

`type` is *exactly* the socket.io event name for the same message, and `data` is *exactly* the
single argument socket.io carried. The payload schemas are unchanged. Only the framing differs.

## 3. Handshake

The first message must be:

```json
{ "type": "hello", "id": "h1", "data": { "token": "<JWT>" } }
```

`id` is optional; when present it is echoed on `ready`.

The token is the same credential socket.io takes in `handshake.auth.token`, verified by the same
code path — signature (HS256 or EdDSA-via-JWKS, per deployment), issuer, audience, expiry, `kind`
claim, and the authorization-epoch floor of architecture §4.3. There is no second verifier.

On success the relay replies and the connection is live:

```json
{ "type": "ready", "id": "h1", "data": { "principal": { "kind": "user", "id": "u-1" } } }
```

`kind` is `"user"` or `"machine"`; it determines which messages the connection may send (§4).

On failure the relay **closes** — it does not reply:

| close code | when |
|---|---|
| `4400` | the first message was not a well-formed `hello`, or a binary message arrived |
| `4401` | no usable token, or the token was refused |
| `4408` | no `hello` within 10 s |
| `1009` | a message exceeded the size ceiling (§6); emitted by the WebSocket layer |

A refusal says nothing beyond the code: `4401` is the only verdict, whether the signature was wrong,
the audience was wrong, or the epoch floor rejected it.

**Pipelining is allowed.** Messages sent after `hello` but before `ready` are queued by the relay
and processed in order once the handshake completes, up to **64 KiB** of queued text; beyond that
the connection is closed with `4400`.

A second `hello` on a live connection is ignored. Identity is fixed at the handshake.

## 4. Messages

### 4.1 Client → relay, user principal

| `type` | `data` | ack |
|---|---|---|
| `room` | `RoomRequest` | yes (§5) |
| `frame` | `RelayFrame` | no |
| `signal` | `SignalMessage` | no |

`RoomRequest` is one of:

```json
{ "type": "machine.join",  "machineId": "m-1" }
{ "type": "session.join",  "sessionId": "s-1" }
{ "type": "session.leave", "sessionId": "s-1" }
```

`machine.join` / `session.join` are authorized against the machine's role lattice; a denial is
`{"ok":false}` and is **uniform** — a machine that does not exist and a machine you may not see are
indistinguishable. `session.leave` always succeeds.

A `frame` or `signal` is forwarded to the machine's uplink **only if this connection is in the
matching room** (`machine:<machineId>` for `scope: "machine"`, `session:<sessionId>` for
`scope: "session"`); otherwise it is dropped in silence. The relay overwrites `senderUserId` with
the identity it authenticated and strips `targetUserId`. Neither field is trusted from a client.

### 4.2 Client → relay, machine principal

| `type` | `data` |
|---|---|
| `uplink` | `UplinkMessage` (`uplink.hello`, `uplink.session.upsert`, `uplink.session.removed`, `uplink.key.grant`, `uplink.presence`) |
| `frame` | `RelayFrame` whose `machineId` is this machine's own; anything else is dropped |
| `signal` | `SignalMessage` with a `targetUserId`; without one it is dropped |

A machine may not send `room`. See §5 for what happens if it tries.

### 4.3 Relay → client

Every one of these is `{"type": <name>, "data": <payload>}` with no `id`, and the name and payload
are identical to the socket.io event of the same name:

| `type` | to whom |
|---|---|
| `registry` | users who may see the subject machine (`registry.machine.online`/`.offline`, `registry.session.upsert`/`.removed`, `registry.user.online`/`.offline`) |
| `frame` | the addressed room, or one user when the machine set `targetUserId` |
| `signal` | the addressed user |
| `presence` | the session room and the owning uplink |
| `viewer.left` | the owning uplink |
| `key.grant` | the grantee |
| `share`, `share.revoked`, `session.fork`, `session.rotate-key` | the target machine's uplink |
| `org` | the affected users |
| `fenced` | an uplink superseded under the writer lease; terminal, the relay closes next |
| `revoked` | a principal whose authorization epoch fell below the floor; terminal |

`fenced` and `revoked` are followed by a close. The relay writes the event before closing, so a
client that reads until the close sees why.

## 5. Acks

socket.io's `room` request replies through an ack callback. Raw WebSocket has no callbacks, so the
correlation id is the equivalent:

```
client:  { "type": "room", "id": "7", "data": { "type": "session.join", "sessionId": "s-1" } }
relay:   { "type": "ack",  "id": "7", "data": { "ok": true } }
```

- `ok` carries the same verdict socket.io's ack carried. `false` is a denial, not an error, and does
  not close the connection.
- The `id` is opaque to the relay: any string of 64 characters or fewer, echoed verbatim. A counter
  is fine. Ids are not required to be unique — the relay keeps no state for them — but a client that
  reuses one cannot tell two replies apart.
- **A `room` message with no `id` is processed and not answered.** This matches socket.io, where the
  ack callback is optional.
- The only acked request is `room`. `frame`, `signal` and `uplink` are fire-and-forget on both
  ingresses.

**One deliberate divergence.** A *machine* principal that sends `room` gets `{"ok":false}` here,
where socket.io registers no `room` listener at all and therefore never invokes the ack — leaving a
client's callback pending forever. Answering is strictly better and no real client does either.

## 6. Size ceiling

The relay applies **1 MiB (1048576 bytes)** to each inbound message and closes with `1009` when it
is exceeded — the same number socket.io's `maxHttpBufferSize` gets, so serving both ingresses does
not double the exposure the number exists to bound. The bound matters because a WebSocket
implementation accumulates a message's fragments before it can be dispatched, so the relay's
worst-case buffer is `connections × 1 MiB`; the ceiling is what makes that finite. It is not raised.
Bulk payloads are split into `transport.chunk` carriers by the sender long before this seam, so the
only frames that approach the ceiling are ones chunking cannot split.

**A sender's budget is 1048512 bytes** (`MAX_RELAY_FRAME_BYTES`: the ceiling less a 64-byte reserve
for framing) for one serialized payload. That number is unchanged from the socket.io path on
purpose: this envelope costs 24 bytes around a `frame` (`{"type":"frame","data":` … `}`), inside the
same reserve socket.io's `42["frame",…]` costs 12 in, so a client that sized a payload for one
ingress fits on the other and needs no per-path arithmetic.

## 7. There is no binary

Nothing on this seam is a binary WebSocket message, and one sent to the relay is refused with close
`4400`.

Bulk payloads do cross the relay, but as base64 inside `RelayFrame.ciphertext`: the client seals
them before sending and the relay only ever sees text. The `CDR1` binary framing in
`@cadre/transport`'s `binary-frame.ts` belongs to the *local* daemon↔client WebSocket, where the
bytes are genuinely bytes, and stops there. A Go implementation of this protocol needs no CDR1
decoder.

## 8. Rooms, and what a second relay node does not do yet

Rooms are the relay's authorization scope, derived per connection at handshake time and adjusted
live:

| room | who is in it |
|---|---|
| `user:<userId>` | every connection of that user |
| `ws:<workspaceId>` | every connection of a member of that workspace |
| `share:<machineId>` | every connection of a user holding an explicit share on that machine |
| `machine:<machineId>` | connections that made an authorized `machine.join` |
| `session:<sessionId>` | connections that made an authorized `session.join` |
| `uplink:<machineId>` | that machine's own uplink connections |

**Cross-node fan-out is not implemented for this ingress.** socket.io's rooms span relay nodes
through `@socket.io/redis-adapter`; the raw ingress keeps its rooms in the node's memory. On a
single-node relay there is no difference. On a multi-node one, until a Redis-backed room adapter
exists here:

- a raw-path client receives only events emitted by the node holding its connection, so a frame from
  a machine whose uplink landed on another node never arrives;
- a membership change or an authorization-epoch bump (§4.3) only reaches raw connections on the node
  that processed it, so a revocation can be applied late or not at all elsewhere;
- the writer-lease fence cannot see a duplicate raw uplink held by another node.

A deployment serving this path across several nodes must therefore pin a client and the machines it
talks to onto one node, or run one node, until that gap is closed.

## 9. Worked example

```
→ { "type": "hello", "id": "1", "data": { "token": "eyJ…" } }
← { "type": "ready", "id": "1", "data": { "principal": { "kind": "user", "id": "u-1" } } }
← { "type": "registry", "data": { "type": "registry.machine.online", "machine": { … } } }
→ { "type": "room", "id": "2", "data": { "type": "session.join", "sessionId": "s-1" } }
← { "type": "ack", "id": "2", "data": { "ok": true } }
← { "type": "presence", "data": { "type": "presence", "sessionId": "s-1", "viewers": [ … ] } }
→ { "type": "frame", "data": { "type": "relay.frame", "scope": "session", "machineId": "m-1",
                               "sessionId": "s-1", "nonce": "…", "ciphertext": "…" } }
← { "type": "frame", "data": { "type": "relay.frame", "scope": "session", … } }
→ { "type": "room", "id": "3", "data": { "type": "session.leave", "sessionId": "s-1" } }
← { "type": "ack", "id": "3", "data": { "ok": true } }
```

## 10. Where the definitions live

| | |
|---|---|
| Envelope, close codes, path, limits | `packages/relay/src/ws-envelope.ts` |
| The ingress | `packages/relay/src/live-ws.ts` |
| Everything it decides | `packages/relay/src/live-core.ts` (transport-free) |
| Payload schemas | `packages/protocol/src/relay.ts` (`RelayFrame`, `RoomRequest`, `SignalMessage`, `UplinkMessage`, `RegistryEvent`) |
| Size constants | `packages/protocol/src/relay.ts` (`MAX_RELAY_SOCKET_MESSAGE_BYTES`, `MAX_RELAY_FRAME_BYTES`) |
| Proof the two ingresses agree | `packages/relay/src/live-parity.test.ts` |
