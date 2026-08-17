# What `docs/relay-ws-protocol.md` left out, measured by implementing it

**Date:** 2026-08-15
**Source:** writing the Go relay (today `services/api/internal/relay`) of
[architecture §9](../specs/2026-08-14-go-services-migration-architecture.md) — from the protocol
document, then pointing the TypeScript relay's own `RawWsClient` at the result
(`packages/relay/src/go-relay-conformance.test.ts`).

A spec nobody has implemented from is a spec that has not been tested. This is the first
independent implementation of `docs/relay-ws-protocol.md`, and this note is what it found. The
document held up well — a working client and server came out of it without reading `live-ws.ts`
for anything except the items below — so what follows is a list of gaps, not a verdict.

Four gaps were already known and are restated with what implementing them actually cost:
ping/pong unspecified, no capability list in `ready`, correlation ids not required unique, no
backpressure. Nine more are new. Each is marked with what a second implementer would do if the
document were all they had.

---

## A. Things a second implementation gets *wrong*, not merely different

### A1. `id` is bounded in characters, and the unit is unstated — §2

> `id` | no | string, ≤ 64 chars

"Chars" has three plausible readings and they disagree. TypeScript's `String.length` counts
**UTF-16 code units**, so an id of 33 emoji is 66 and is refused. A Go implementation reaching
for `len(id)` counts **bytes** (132, also refused, but for a different set of inputs) and one
reaching for `utf8.RuneCountInString` counts **runes** (33, *accepted* — a message the
TypeScript relay drops and this one processes).

Rune-counting is the natural Go spelling and it is the wrong one. Fixed here by counting UTF-16
code units explicitly (`envelope.go`, `utf16Length`) with a test that pins 32 astral characters
as accepted and 33 as refused. **The document should say "UTF-16 code units", or better, state
the bound in bytes and have both implementations count bytes.**

### A2. "is not an object" does not say what `null` is — §2

> is not an object (an array counts as not an object)

The parenthetical rules out the case a reader would ask about and leaves three that behave
differently across languages. `null` is the dangerous one: `typeof null === "object"` in
JavaScript, so the TypeScript codec needs an explicit `parsed === null` check, and a Go decode
into `map[string]json.RawMessage` produces a **nil map with no error**. Both implementations
happen to reject it; neither does so because the document said to. `7` and `"hello"` are the
other two.

**The document should say: the message must be a JSON object — `null`, an array, a string, a
number and a boolean are all "not an object".**

### A3. A member that is present and `null` is not covered at all — §2

> has a non-string `id`

Is `{"type":"room","id":null}` an id that is "non-string"? In TypeScript, yes — `typeof null !==
"string"` — and the message is dropped. In Go, unmarshalling a JSON `null` into a `string`
**succeeds and leaves the destination untouched**, so the obvious implementation reads it as
`""`, treats the envelope as having no correlation id, and *processes the request without
answering it*. That is a silent divergence on a message the other relay drops entirely.

Found by a test rather than by reading (`envelope_test.go`, "a null id"). Fixed by decoding
through a `*string`. **The document should state that a member present with the value `null` is
treated as absent-and-invalid, i.e. the message is ignored.**

### A3b. …and the same trap is in every *payload*, not just the envelope — §2, §4

A3 was found and fixed in the envelope decoder in the first pass, written up here, and then
**reintroduced in every payload decoder in the same commit** — `hello`, `frame`, `signal`,
`room` all went through a struct decode. An independent review found it. Two consequences,
measured:

- `{"Token":"<valid token>"}` **authenticates**, because `encoding/json` matches field names
  case-insensitively and JavaScript property lookup does not. Likewise
  `{"TYPE":"machine.join","MACHINEID":"m-1"}` is a room join. Neither is a privilege escalation —
  the token still has to verify and the join still goes through the lattice — but both are
  messages the other relay drops.
- `{"targetUserId": null}` on a machine's `frame` decoded to a nil pointer, was read as "no
  target", and the frame was **delivered to the whole scope room** instead of being dropped.
  That one changed delivery.

The generalisable lesson is not "Go is different"; it is that **the document describes the
envelope's JSON semantics and delegates the payloads' to zod**, so an implementer fixes the trap
once where the document talks about it and reintroduces it everywhere the document points
elsewhere. Fixed here by routing every decode through one place (`jsonmembers.go`) with the
rule stated once. **The document should state the JSON-value semantics as applying to `data`
too, not only to the envelope.**

### A3c. `.optional()` on a `min(1)` string means an empty value is *invalid*, not absent — §4

`RelayFrame.targetUserId` is `UserId.optional()` where `UserId` is `z.string().min(1)`. So
`{"targetUserId":""}` does not mean "no target": it fails the schema and the **whole frame is
dropped**. The natural implementation treats an empty optional string as absent and delivers the
frame to the scope room — which is what this one did until the review.

The document never mentions minimum lengths at all, so this is only discoverable from
`packages/protocol`. It matters because the difference is *where a message goes*, not whether it
is well formed.

### A4. Nothing says the relay *strips unknown members* from a payload — §2, §4

> A malformed **payload** — a `data` that fails the schema for its `type` — is dropped silently.

This describes rejection and says nothing about what happens to a payload that *passes*. zod
strips unknown keys, so the TypeScript relay forwards exactly the schema's members: a client
that attaches `{"debug": true}` to a `relay.frame` finds it gone on the far side.

The natural Go implementation forwards `data` as an opaque `json.RawMessage` — less code, no
schema to maintain, and the payload arrives *widened*. Whether that matters depends on the
daemon's parser, which is not this document's business, but a relay that sometimes preserves and
sometimes strips is a relay with two behaviours. Implemented here by decoding into structs and
re-marshalling (`payloads.go`), which costs a schema in the second language.

**The document should say whether a forwarded payload is the sender's bytes or the schema's
members.** It is a routing question, so it belongs here rather than in `protocol`.

### A5. `RelayFrame`'s refinement is not in the document — §4, §9

The worked example shows a session-scoped frame with a `sessionId`, and §4.1 says a `frame` is
forwarded to `session:<sessionId>` for `scope: "session"`. What it never says is that
`sessionId` is **required** when the scope is `session` — a `.refine` on the zod schema, and the
only place the rule is written down.

An implementation that missed it routes a session-scoped frame with no session id to the room
named `session:` — a single room shared by every such frame from every machine, i.e. a
cross-session delivery rather than a dropped message. This is the one finding on the list with a
plausible security consequence. It is asserted in both suites here.

**The document should state the requirement inline in §4.1, not leave it to
`packages/protocol/src/relay.ts`.**

### A6. "the addressed room, or one user when the machine set `targetUserId`" understates the rule — §4.2, §4.3

§4.2 says a machine's `frame` is dropped unless its `machineId` is the machine's own, and §4.3
says a `frame` goes to "the addressed room, or one user when the machine set `targetUserId`".
Neither says which id the *room name* is built from. Building it from the payload is the obvious
reading and is redundant-but-harmless given the drop rule — until someone relaxes the drop rule,
at which point the payload becomes the routing key. `live-core.ts` builds the room from the
authenticated id (`machine:${machineId}`, the closure's, not the frame's).

Not a divergence today. Worth one sentence, because the two readings differ in exactly the
scenario the drop rule exists to prevent.

---

## B. Behaviour the document specifies that a second implementation cannot reproduce

### B1. The 64 KiB pre-handshake queue is an artifact of one event loop — §3

> Messages sent after `hello` but before `ready` are queued by the relay and processed in order
> once the handshake completes, up to **64 KiB** of queued text; beyond that the connection is
> closed with `4400`.

The *promise* here is ordering, and it is implementable. The *bound* is not a wire behaviour at
all: it exists because the TypeScript ingress is event-driven and must buffer messages that
arrive while `checkToken` is in flight. A Go relay authenticates synchronously in the read loop,
so there is no queue — a pipelined message stays in the socket receive buffer and is read, in
order, the moment the handshake completes. The 64 KiB limit is unobservable, and a client that
exceeds it is **served** here and **closed** there.

That divergence is strictly more permissive, so it is safe in the direction that matters, but a
conformance suite asserting the close would fail this implementation. **§3 should separate the
guarantee (order is preserved) from the implementation detail (this relay's queue is bounded),
and say that a client must not rely on the close.**

### B1b. `id` may be present and empty, and §5 does not say whether that is an id — §2, §5

> **A `room` message with no `id` is processed and not answered.**

`{"type":"room","id":""}` has an `id`: it is a string and 0 ≤ 64, so the TypeScript codec accepts
it, and `live-ws.ts` acks whenever `envelope.id !== undefined` — so an empty id **is** answered,
with `"id":""` echoed. The natural Go representation is a plain `string`, which collapses
"absent" and `""` into one value and leaves such a client waiting for an ack forever. Fixed here
with a `*string`; found by review, not by the document.

**§5 should say "no `id` member" rather than "no `id`", or forbid the empty id outright.**

### B1c. The close that follows `revoked` has no code in the document, and the two implementations cannot agree on one — §3, §4.3

> `fenced` and `revoked` are followed by a close. The relay writes the event before closing, so a
> client that reads until the close sees why.

Which close? §3's table is explicitly the *handshake* refusals (`4400`, `4401`, `4408`), and
nothing covers a terminal event mid-connection. `live-core.ts` calls `connection.close()` with no
arguments, which in `ws` sends a close frame with **no status**, so the peer observes `1005`.
`coder/websocket` has no equivalent: every close it writes carries a code, and `1005` is one of
the codes RFC 6455 forbids on the wire. So the Go relay cannot reproduce the TypeScript
behaviour even in principle.

It sends `1000` — normal closure — on the reasoning that a client must not treat a revocation as
a transport error to retry through, and that the reason it needs is in the `revoked` event, which
is written first and drained before the close. But a conformance client asserting a specific code
would fail one implementation or the other whichever number were chosen.

**§4.3 should name the close code for `fenced` and `revoked` explicitly**, and it should not be
`1005`: that code exists only as a local "no status was received" signal and cannot be sent.

### B2. Close-code sequencing after the handshake deadline is unspecified — §3

Nothing says what happens if a client's first message arrives *while* the relay is closing the
connection for `4408`. Both implementations race here; both resolve it with a one-shot guard, and
neither behaviour is derivable from the document. Minor, and worth a sentence saying the first
close wins.

### B3. Ping/pong is unspecified, and the second implementation has a failure mode the first does not — §3, previously known

Already on the list, and checked rather than assumed in both libraries: `ws` and
`coder/websocket` both **answer** a ping with a pong automatically, and **neither sends** one. So
the two relays agree today — an idle connection behind a proxy with an idle timeout dies on both
— and the gap is that the document does not say whose job keepalive is, so a client author has
nothing to implement against.

What implementing it *added* is a Go-specific hazard the document could warn about in one
sentence. `coder/websocket`'s contract is "you must always read from the connection, otherwise
control frames will not be handled": pongs are written from inside `Read`. A relay whose read
loop is blocked or has returned therefore stops answering pings while the socket is still open,
which in Node is impossible because the event loop dispatches them independently. Any Go
implementation must keep a reader running for the life of the connection; this one does, because
its read loop is the connection's lifetime, but that is a property worth stating rather than
arriving at.

---

## C. Things the document says that are wrong or misleading

### C1. `1009` is attributed to "the WebSocket layer" without saying whose — §3, §6

> `1009` | a message exceeded the size ceiling (§6); emitted by the WebSocket layer

True for `ws` and true for `coder/websocket`, and true by coincidence: both apply the limit while
reading and answer 1009 themselves. A library that instead returned an error and left the close
to the application would produce a relay that closes 1006 or 1000 here. The sentence reads as an
observation about this deployment; it needs to be a requirement ("the relay closes with 1009").

### C2. §6's byte arithmetic is stated for socket.io and not restated for a fresh implementation — §6

> **A sender's budget is 1048512 bytes** (`MAX_RELAY_FRAME_BYTES`: the ceiling less a 64-byte
> reserve for framing)

The 64-byte reserve exists because socket.io's `42["frame",…]` costs 12 bytes. On `/relay/v1` the
envelope costs 24. The paragraph explains why a sender does not need per-path arithmetic, which
is the right conclusion, but a reader implementing *only* this path is left to work out that the
number they enforce is 1 MiB and the number they document to senders is 1048512. Fine as is;
noted because two of the three numbers in that paragraph belong to a protocol this document
otherwise does not describe.

### C3. §10's pointer to `live-core.ts` is where the real specification lives

Five of the findings above (A4, A5, A6, and the two below) were only answerable by reading
`packages/relay/src/live-core.ts`. §10's "Everything it decides" is doing more work than a
pointer should:

- **the room a `session.join` authorizes against.** §4.1 says joins are "authorized against the
  machine's role lattice" and never says that a session join resolves *the session's machine*
  first, so a session id naming no session denies with the same `{ok:false}` as one on a machine
  you cannot see. Guessable, unstated.
- **what a user's connection joins at handshake time.** §8's table lists `user:<userId>` as "every
  connection of that user", which is enough to infer the join — but §4.2's targeted `frame` only
  works *because* of it, and neither section references the other. An implementation that joined
  `user:<id>` lazily, on first need, would drop targeted frames sent before the first join.

---

## D. Confirmations — places the document was precise enough to implement blind

Worth recording, because a findings list reads as a criticism otherwise. Each of these was
implemented from the document alone and passed the TypeScript conformance suite first try:

- the uniform deny (§4.1) — a machine that does not exist and one you may not see are one answer;
- ack-only-when-correlated (§5), including that an uncorrelated `room` is still *processed*;
- the machine-principal `room` divergence (§5) — the document flags it as deliberate, which is
  exactly why it was implemented rather than "fixed";
- unknown `type` ignored, second `hello` ignored (§2, §3);
- binary refused with `4400` (§7), and the reasoning for why there is no CDR1 decoder to write;
- the close-code table (§3) as a whole;
- `senderUserId` overwritten and `targetUserId` stripped on the client→machine path (§4.1) — the
  one sentence in the document that is load-bearing for authorization, and it is unambiguous.

---

## E. Recommended edits, ranked

1. **A5** — state the `sessionId`-required-for-session-scope rule in §4.1. Routing consequence.
2. **A3, A3b, A3c, A1, A2** — one section in §2 nailing down JSON-value semantics, stated as
   applying to `data` as well as to the envelope: `null` members are not absent members, an
   optional member with a minimum length is invalid rather than absent when empty, what counts as
   an object, and the unit of the id bound. This is the cluster that produced the most defects,
   including one that changed delivery.
3. **A4** — say whether a forwarded payload is stripped to its schema.
4. **B1b** — say whether `id: ""` is a correlation id. One word: "no `id` **member**".
5. **B1** — separate §3's ordering guarantee from the queue bound; say a client must not rely on
   the `4400`.
6. **C1** — make 1009 a requirement rather than an observation.
7. **B3** — decide keepalive, or say explicitly that it is the deployment's business and that
   implementations differ.
8. **A6, B2, C3** — one sentence each.

---

## F. Postscript: how these were found, and what that says about the method

Six of the fifteen findings — A3b, A3c, B1b, and the three concurrency defects noted in the
commit that fixed them — came from **an independent model reviewing the finished Go diff**, not
from writing it and not from the conformance suite. That is worth recording, because the
conformance suite was green on every one of them:

- `{"targetUserId":null}` broadcasting to the scope room was not covered, because the suite was
  written from the same misunderstanding as the server.
- `{"Token":"…"}` authenticating was not covered, for the same reason.
- A teardown deadlock behind a peer that stops reading has no natural test at all.

The suite's value is real and was demonstrated separately (removing the sender stamping fails one
case; removing the room check and the lattice verdict fails four). But a conformance suite
written by the implementer tests the implementer's *reading* of the spec, and the class of defect
it cannot catch is exactly the class where the reading was wrong in both halves. A second reader
is what closes that, and on this slice it found the only defect with a delivery consequence.
