/**
 * The raw-WebSocket wire between a relay and its clients.
 *
 * Normative description for implementers (including the Go relay of architecture §9):
 * `docs/relay-ws-protocol.md`. This module is the TypeScript half; it is deliberately small enough
 * that the document and the code can be read against each other in one sitting.
 *
 * # The envelope
 *
 * One WebSocket **text** message carries exactly one UTF-8 JSON object:
 *
 * ```json
 * { "type": "room", "id": "7", "data": { "type": "session.join", "sessionId": "s-1" } }
 * ```
 *
 * - `type` (required, non-empty string) — the discriminant. It is *exactly* the socket.io event
 *   name the same message has on the other ingress, and `data` is *exactly* the single argument
 *   socket.io carried. That one-to-one mapping is the reason the two paths can be proved to agree:
 *   the payload schemas (`RoomRequest`, `RelayFrame`, `SignalMessage`, `UplinkMessage`,
 *   `RegistryEvent`, …) are untouched, and only the framing differs.
 * - `id` (optional string, ≤ {@link MAX_CORRELATION_ID_LENGTH}) — the correlation id. Present only
 *   on a request whose reply the sender wants to match; echoed verbatim on the reply.
 * - `data` (optional) — the payload.
 *
 * Unknown `type` values are **ignored**, not refused: the protocol grows additively (architecture
 * §2.2), and a client that speaks a newer relay's vocabulary must not be disconnected for it.
 *
 * # Acks
 *
 * socket.io's `room` request replies through an ack callback, which raw WebSocket has no equivalent
 * of. The correlation id is that equivalent: a `room` message carrying `id` is answered by
 * `{"type":"ack","id":<same id>,"data":{"ok":true|false}}`. The `ok` boolean is the same verdict
 * socket.io's ack carried, so success and failure are distinguished exactly as before — a denied
 * join is `{"ok":false}`, not a close and not an error.
 *
 * A `room` message **without** an `id` is processed and not answered, matching socket.io, where the
 * ack callback is optional and a client that passes none simply never learns the verdict.
 *
 * # Binary
 *
 * There is none on this seam, and binary messages are refused with a close. Bulk payloads reach the
 * relay as base64 inside `RelayFrame.ciphertext` — the relay only ever sees sealed text — so `CDR1`
 * (`@cadre/transport`'s `binary-frame.ts`) applies to the local daemon↔client seam and stops there.
 * Refusing rather than dropping because a binary message is never valid here, and a silent drop is
 * the hardest possible way for another implementer to discover that.
 */

/**
 * The path the raw ingress is served on. socket.io keeps `/socket.io/`, so the two never contend
 * for an upgrade (architecture §8.3: "both ingresses, on distinct paths").
 *
 * Versioned in the path rather than negotiated in a header, because the first thing a Go client
 * needs is a URL, and a path is the one piece of routing every proxy in front of the relay already
 * understands.
 */
export const RELAY_WS_PATH = "/relay/v1";

/**
 * How long a connection may stay unauthenticated.
 *
 * Ten seconds, not the local transport's two (`@cadre/transport`'s `AUTH_DEADLINE_MS`): that one
 * guards a loopback socket where a slow hello means a bug, this one crosses the internet where it
 * means a bad minute. It bounds how many un-authenticated sockets an unauthenticated peer can hold
 * open, which is the only thing it is for.
 */
export const RELAY_WS_HANDSHAKE_TIMEOUT_MS = 10_000;

/**
 * Correlation ids are echoed, so they are bounded. 64 characters is far more than a counter or a
 * UUID needs; anything longer is a client bug or an attempt to make the relay quote a large string
 * back, and the message is dropped.
 */
export const MAX_CORRELATION_ID_LENGTH = 64;

/**
 * Close codes. 4000–4999 is the range RFC 6455 reserves for applications, so none of these can be
 * produced by a network failure or by an intermediary.
 *
 * `1009` is not listed because the relay never sends it deliberately: `ws` emits it itself when a
 * message exceeds `maxPayload`, which is how the size ceiling is enforced (see `live-ws.ts`).
 */
export const RELAY_WS_CLOSE = {
  /** The handshake was refused. Same verdict as socket.io's `connect_error("unauthorized")`. */
  UNAUTHORIZED: 4401,
  /** The peer broke the framing rules: a non-hello first message, or a binary message. */
  PROTOCOL: 4400,
  /** No `hello` within {@link RELAY_WS_HANDSHAKE_TIMEOUT_MS}. */
  HANDSHAKE_TIMEOUT: 4408,
} as const;

/** A decoded envelope. `data` is *not* validated here — the core's zod schemas own that. */
export type RelayWsEnvelope = {
  readonly type: string;
  readonly id?: string;
  readonly data?: unknown;
};

/**
 * Serialize one envelope.
 *
 * Key order is fixed at `type`, `id`, `data` by the object literal, and `id` disappears when
 * undefined. That matters only for one thing, and it is measured rather than assumed
 * (`ws-envelope.test.ts`): the constant overhead this adds to a `frame` has to stay inside the
 * reserve `MAX_RELAY_FRAME_BYTES` already subtracts for socket.io's own framing, or a sender that
 * sized its frame for one ingress would be disconnected by the other.
 */
export const encodeEnvelope = (envelope: RelayWsEnvelope): string =>
  JSON.stringify({ type: envelope.type, id: envelope.id, data: envelope.data });

/**
 * Parse one inbound text message, or null if it is not a well-formed envelope.
 *
 * Null means "ignore this message", never "close the connection" — the caller decides, and for
 * every message after the handshake it decides to ignore, matching socket.io, where a malformed
 * payload is dropped by `safeParse` without any effect on the socket.
 */
export const decodeEnvelope = (raw: string): RelayWsEnvelope | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const candidate = parsed as { type?: unknown; id?: unknown; data?: unknown };
  if (typeof candidate.type !== "string" || candidate.type === "") return null;
  if (candidate.id !== undefined) {
    if (typeof candidate.id !== "string") return null;
    if (candidate.id.length > MAX_CORRELATION_ID_LENGTH) return null;
  }
  return {
    type: candidate.type,
    ...(candidate.id === undefined ? {} : { id: candidate.id as string }),
    data: candidate.data,
  };
};

/** The `data` of a client's opening `hello`. */
export type RelayWsHello = {
  readonly token: string;
};

/** Read a `hello` payload. Returns null when there is no usable token in it. */
export const decodeHello = (data: unknown): RelayWsHello | null => {
  if (typeof data !== "object" || data === null) return null;
  const token = (data as { token?: unknown }).token;
  if (typeof token !== "string" || token === "") return null;
  return { token };
};
