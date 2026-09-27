# The relay's raw-WebSocket protocol (`/relay/v1`)

**Status:** normative, and the only relay wire there is. It was written for
`packages/relay`'s raw ingress as of the dual-stack slice of
[architecture §8.3](./superpowers/specs/2026-08-14-go-services-migration-architecture.md);
that relay was deleted on 2026-08-16 and the sole implementation is now
`services/api/internal/relay` (Go). Every mention of socket.io below is a comparison with
something that no longer exists, kept because it is the reason several of these rules are
shaped the way they are.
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

The relay serves **one** ingress:

| | path | framing |
|---|---|---|
| raw WebSocket (this document) | `/relay/v1` | one JSON object per text message |

There were two until 2026-08-16 — this one and socket.io on `/socket.io/`, driven by the same
authorization core so a client's rooms, verdicts and delivered events did not depend on which it
chose. Every first-party client (the desktop registry, the daemon's uplink, and
`RelayTransportClient`) moved to this path, `socket.io-client` stopped being a dependency of any of
them, and the relay that served the other ingress was then deleted.

What a client has to do that the server does not is §11, and it is worth reading before writing
one: three of those obligations were socket.io's, are not this protocol's, and are invisible until
the day a connection quietly stops coming back.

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
claim, the authorization-epoch floor of architecture §4.3, and — for `kind: "machine"` — the `cnf`
binding of §3.1. There is no second verifier.

On success the relay replies and the connection is live:

```json
{ "type": "ready", "id": "h1", "data": { "principal": { "kind": "user", "id": "u-1" } } }
```

`kind` is `"user"` or `"machine"`; it determines which messages the connection may send (§4).

**`ready` means attached.** The relay joins every room this connection's own admission entitles it
to — `user:<userId>` or `uplink:<machineId>`, plus the visibility rooms of §8 — *before* it writes
`ready`. So a connection that has read `ready` is operational: a frame another connection addresses
at it the instant afterwards is delivered, and no client needs to wait for a second milestone or
send anything first to establish itself. Two consequences are visible to a client:

- the connection's **own** `registry.user.online` is the one event deliberately held back until
  after `ready`, so the ordering on a client's own socket is unchanged;
- anything *else* may precede `ready` on the wire — a `revoked` from a bump that landed during the
  handshake, or a `fenced` from an uplink superseded in the same window (§4.3), because the room
  membership those are addressed through now exists before the response does. A client must
  therefore process what it reads before `ready` rather than discarding it; in particular a
  terminal event before `ready` is the relay's verdict on the handshake, and the close that follows
  it carries `1000`, which says nothing on its own.

On failure the relay **closes** — it does not reply:

| close code | when |
|---|---|
| `4400` | the first message was not a well-formed `hello`, or a binary message arrived |
| `4401` | no usable token, or the token was refused |
| `4403` | the token was accepted and the proof of possession was not (§3.1) |
| `4408` | no `hello` within 10 s |
| `1009` | a message exceeded the size ceiling (§6); emitted by the WebSocket layer |
| `1011` | the relay itself failed while posing §3.1's challenge — **retry this one** |

A token refusal says nothing beyond the code: `4401` is the only verdict, whether the signature was
wrong, the audience was wrong, the epoch floor rejected it, or a machine token carried no `cnf`.
`4403` is the one refusal that is *not* folded into it, and §3.1 says why.

**Pipelining is allowed.** Messages sent after `hello` but before `ready` are queued by the relay
and processed in order once the handshake completes, up to **64 KiB** of queued text; beyond that
the connection is closed with `4400`. A machine connection is the exception: between the
`challenge` and the `proof` the relay reads exactly one message, so anything pipelined into that
window is a `4403`.

A second `hello` on a live connection is ignored. Identity is fixed at the handshake.

### 3.1 Proof of possession, for a machine principal

A `kind: "machine"` token carries RFC 7800's `cnf` claim:

```json
{ "kind": "machine", "sub": "m-1", "cnf": { "jkt": "<thumbprint>" } }
```

`jkt` is the RFC 7638 thumbprint of the machine's **enrolment key** — the same key
`POST /auth/challenge` + `POST /auth/verify` made it sign a nonce with to be issued the token.
Holding the token is therefore no longer enough to be the machine; the relay makes the connecting
peer prove it holds the key as well:

```
client → relay   hello      {"token":"…"}
relay  → client  challenge  {"nonce":"<32 random bytes, base64>"}
client → relay   proof      {"publicKey":"…","signature":"…"}
relay  → client  ready      …
```

- The `challenge` echoes the `hello`'s `id`, as `ready` does. Only a machine principal receives
  one; a user handshake is unchanged.
- Both base64 fields use the **standard, padded** alphabet — the one `@cadre/crypto` writes and
  the one the machine's key is stored in. Base64url will not match its own thumbprint.
- The nonce is fresh per connection, held only for the duration of that handshake, and admits
  exactly one attempt: the next message must be a valid `proof` or the connection closes.
- The signature is a detached Ed25519 signature over the UTF-8 bytes of

  ```
  "cadre-relay-pop:v1:" + <machine id> + ":" + <base64 nonce>
  ```

  The machine id is the client's **own**, from its configuration — the relay does not send it. The
  domain prefix is required: `POST /auth/challenge` has this key sign a bare 32-byte nonce, so
  without the prefix a proof produced here would be a valid answer to that route.
- The exchange happens inside the 10 s handshake budget; a peer that receives a challenge and says
  nothing is closed with `4408`, not `4403`.
- A relay that cannot produce a nonce closes `1011`, not `4403`. The distinction is the whole point
  of spending a code: `4403` is terminal at every client, and a relay's own failure reported as a
  client's permanent misconfiguration would take a fleet offline until each daemon was restarted.

**A failed proof is `4403`, deliberately not `4401`.** The three refusals a machine can meet call
for three different responses — mint a fresh token (`4401`), fix the key this process is using
(`4403`), stop (`revoked`, §4.3) — and a client that could not tell them apart would retry the
unfixable one forever. `4403` reveals only that the token is valid and the peer does not hold the
key, which tells the holder of a stolen token nothing it did not already know.

**No transition mode.** A machine token minted without `cnf` is refused outright, at `4401`, rather
than admitted with the absence recorded. The claim and the challenge shipped together with the
issuer, the relay and the daemon, tokens are short-lived, and a "record it and continue" mode is one
in which the replay this closes is still possible and which nothing would ever turn off.

**REST is not covered.** `cnf` binds the credential everywhere and both services refuse a machine
token without it, but only this socket handshake challenges. A stolen machine token remains
replayable against the REST surface for its TTL; closing that needs a per-request proof (DPoP's
shape) and is separate work.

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
`scope: "session"`) **and that room was joined against the same `machineId`**. For a session scope
that is the machine the session runs on, as `session.join` resolved it. Anything else is dropped in
silence. The relay overwrites `senderUserId` with the identity it authenticated and strips
`targetUserId`. Neither field is trusted from a client.

A `machine:` or `session:` room is held only while the lattice still grants it. When a user's rooms
are re-derived (an org event, a share change, or the periodic sweep), every such room is re-checked,
and one the user may no longer read is left. A `session:` room takes its relay viewer with it: the
roster entry is removed, the session's `presence` is re-sent, and the machine gets `viewer.left` once
the user's last connection to that session is gone. Two limits apply:

- The room is left **silently**, as a visibility room is. The client learns of the revocation from
  the `org` and `registry` events it already receives.
- A read failure keeps the room, and the next re-check asks again.

### 4.2 Client → relay, machine principal

| `type` | `data` |
|---|---|
| `uplink` | `UplinkMessage` (`uplink.hello`, `uplink.session.upsert`, `uplink.session.removed`, `uplink.key.grant`, `uplink.presence`) |
| `frame` | `RelayFrame` whose `machineId` is this machine's own; anything else is dropped |
| `signal` | `SignalMessage` with a `targetUserId`; without one it is dropped |

A machine's session-scoped `frame` is also dropped when the session's row names another machine. A
session with no row is allowed, because a daemon's "unknown session" refusal is exactly that frame.
A `frame` or `signal` with a `targetUserId` is dropped when that user may not read this machine.
These checks are cached per connection, and a failed store read drops the frame.

A session-scoped `frame` from a machine, and the `presence` and `mention.state` events for a
session, reach only the connections in `session:<sessionId>` that joined it against that machine.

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

### 4.4 One human, many devices

Every `cadre login` mints a fresh device keypair, so a person signed in on a laptop and a desktop
holds two unrelated private keys. Three members carry that, and all three are **additive** — a
client that ignores them behaves exactly as it did before:

| where | member | meaning |
|---|---|---|
| `share` payload, `GET /machines/{id}/shares`, `GET /machines/{id}/owner` | `devices` | `[{deviceId, publicKey}]`, every **live** (unrevoked) device, oldest first |
| the same payloads | `publicKey` | unchanged: the *oldest* live device's key, for a client that predates `devices` |
| `uplink.key.grant` / `key.grant` | `granteeDeviceId` | which of the grantee's devices this box was sealed for; part of the grant's identity, so one box per device coexist. Absent means the pre-multi-device row |

A machine that seals to `publicKey` alone reaches whichever machine its grantee signed in on first,
and nothing else — issue #180. A machine that seals one box per entry in `devices`, stamping each
with that entry's `deviceId`, reaches all of them. `GET /machines/{id}/keys` returns every grant for
the calling **user**, across devices, because the relay cannot tell which device is asking; the
caller finds the one its own private key opens.

A device enrolled after a grant was sealed is picked up by the relay's share sweep within one tick
(it diffs the whole share value, and the device set is part of it). A *machine owner's* new device
is the exception: `GET /machines/{id}/owner` is a pull, so a daemon sees it at its next reconnect.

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
bytes are genuinely bytes, and stops there. A Go or Rust implementation of this protocol needs no
CDR1 decoder — `crates/cadre-relay-client` has none.

## 8. Rooms, and what a second relay node does not do yet

Rooms are the relay's authorization scope. The ones a connection holds from its own identity and
visibility — `user:`, `uplink:`, `ws:`, `share:` — are derived **and joined** per connection during
the handshake, before `ready` is written (§3); the rest are joined by an authorized `room` request
(§4.1), and every membership is adjusted live afterwards as entitlements change:

| room | who is in it |
|---|---|
| `user:<userId>` | every connection of that user |
| `ws:<workspaceId>` | every connection of a member of that workspace |
| `share:<machineId>` | every connection of a user holding an explicit share on that machine |
| `machine:<machineId>` | connections that made an authorized `machine.join` |
| `session:<sessionId>` | connections that made an authorized `session.join` |
| `uplink:<machineId>` | that machine's own uplink connections |

**Cross-node fan-out.** The Go relay carries rooms across nodes over its own Redis bus
(`internal/relay/cluster.go`, `redisbus.go`), which is what `CADRE_RELAY_REDIS_URL` configures.
The paragraph that follows described the state of the *TypeScript* raw ingress, which kept its
rooms in one node's memory while socket.io's spanned nodes through `@socket.io/redis-adapter`; it
is left because the failure modes it names are exactly what a deployment with no Redis configured
still gets. **Without `CADRE_RELAY_REDIS_URL`, on more than one node:**

- a raw-path client receives only events emitted by the node holding its connection, so a frame from
  a machine whose uplink landed on another node never arrives;
- a membership change or an authorization-epoch bump (§4.3) only reaches raw connections on the node
  that processed it, so a revocation can be applied late or not at all elsewhere;
- the writer-lease fence cannot see a duplicate raw uplink held by another node.

A deployment serving this path across several nodes must therefore configure Redis, or pin a
client and the machines it talks to onto one node, or run one node.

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
| Envelope, close codes, path, limits | `services/api/internal/relay/envelope.go` |
| The ingress | `services/api/internal/relay/server.go` |
| §3.1's challenge, and the whole replay argument | `services/api/internal/relay/pop.go`; the `cnf` claim it checks against is `services/api/internal/tokens/confirm.go` |
| The role lattice every verdict comes from | `services/api/internal/relay/role.go` |
| Cross-node fan-out | `services/api/internal/relay/cluster.go`, `redisbus.go` |
| Payload schemas | `packages/protocol/src/relay.ts` (`RelayFrame`, `RoomRequest`, `SignalMessage`, `UplinkMessage`, `RegistryEvent`) — authored in Zod; the Go and Rust types are generated from the JSON Schema it emits |
| Size constants | `packages/protocol/src/relay.ts` (`MAX_RELAY_SOCKET_MESSAGE_BYTES`, `MAX_RELAY_FRAME_BYTES`) |
| A client driven against the real binary | `packages/transport/src/relay-ws-socket.go.test.ts` (TypeScript), `crates/cadre-forwarder/tests/live_relay.rs` (Rust) |
| A second implementation of §2, in another language | `crates/cadre-relay-client/src/envelope.rs` — a Rust transcription of the envelope rules, with the decoder disagreements it had to resolve written down |


## 11. Writing a client: five things this protocol does not do for you

Everything above describes what the relay does. socket.io additionally did a great deal *in the
client library*, and none of it survived the move to a bare WebSocket. Each of the following was
found by porting the first-party clients across; the reference implementation is
`packages/transport/src/relay-ws-socket.ts`.

**1. Correlate replies by `id`, and by nothing else.** socket.io bound an ack callback to its own
emit. Here the only link is the correlation id, and `room` is answered *asynchronously* — the relay
reads its store — so two joins issued together can be answered in either order. A client that
resolves "the oldest outstanding request" on whichever `ack` arrives first is correct under every
in-order test and hands one join's verdict to another the moment the store is slower for one of
them. An `ack` whose `id` matches nothing must be dropped, not applied to the nearest waiter.

**2. Reconnect, forever, and re-join.** Nothing in the protocol reconnects. Rooms are per
*connection* (§8), so a redial that does not re-issue its `machine.join` / `session.join` produces a
live socket that receives nothing — the hardest failure here to see, because everything looks
connected. Backoff should be jittered: every client of a relay that has just restarted redials at
the same instant otherwise.

**3. Tell an eviction from an outage.** A close frame does not say which it was. The signal is
§4.3's terminal events: a close *preceded* by `revoked` or `fenced` is the relay refusing this
principal and will not heal, and a client that redials through it loops until its token expires.
`4403` is the second signal, and the only refusal a *code* alone identifies: the token was fine and
the possession proof was not (§3.1), which no redial fixes because a freshly minted token is bound
to the same key it just failed to prove. Treat it as terminal and say so — a wrong key file
otherwise presents as an endless backoff with nothing in any log. The same applies to a client that
is *asked* for a proof and has no key to answer with: that is local configuration, not an outage,
and it must not inherit the retry a failed token mint gets.

Every other close — including `1009`, `4400` and `4401` — is worth retrying, because a refused token
may be re-mintable and the alternative is a client that gives up silently. **This applies to the
handshake too**: since `ready` means attached (§3), a `revoked` or `fenced` can arrive *before*
`ready`, and a handshake loop that classifies the close on its code alone reads that refusal as a
blip and reconnects against it forever.

**4. Keep the connection alive, and notice when it is not.** *The protocol defines no heartbeat, and
neither implementation applies a read deadline*, so an idle connection is never timed out by the
server and a half-open one (the peer vanished without a FIN) is invisible to a client that only
reads. socket.io's engine.io pinged every 25 s and declared `ping timeout` after 20 s more; that was
load-bearing for an idle machine uplink, which would otherwise stay advertised online with nothing
able to reach it. Until a `ping`/`pong` exists here, the round trip available to *both* principal
kinds on *both* implementations is a `room` request: `session.leave` on a session never joined
always succeeds (§4.1), and a machine's `room` is answered `{"ok":false}` (§5). Neither mutates
anything.

**5. Bound the attempt, and bound the queue.** An HTTP server whose upgrade nobody claims neither
answers nor closes: the socket stays in CONNECTING and no `close` event ever arrives to drive a
redial. A relay mid-restart, a proxy holding the connection and a mistyped path all look like that,
so an attempt needs its own deadline (socket.io's was 20 s). Likewise, emits made while the
connection is down have to go somewhere; socket.io's buffer was unbounded, which for a client that
stays down while a session streams is an unbounded allocation.

And one thing the *sender* owes §6: measure a message against the ceiling **before** sending it.
The answer to an oversized message is close `1009`, which takes down every session on that
connection for what was one message's problem.
