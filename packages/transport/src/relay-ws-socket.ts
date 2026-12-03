/**
 * The client half of the relay's raw-WebSocket protocol (`docs/relay-ws-protocol.md`).
 *
 * This is what replaces `socket.io-client` in every CADRE client. It is deliberately shaped as a
 * *socket.io-compatible facade* rather than a new API: `on(name, handler)` / `emit(name, payload,
 * ack?)` / `connect()` / `disconnect()`, with the same synthetic `connect`, `connect_error` and
 * `disconnect(reason)` events socket.io raised. Three call sites — the desktop registry, the
 * daemon's uplink and this package's `RelayTransportClient` — carry a great deal of hard-won logic
 * keyed off those exact events (re-join every room on `connect`, tear down only on
 * `"io server disconnect"`, …). Porting all of it to a new event vocabulary in the same change that
 * swaps the wire would have made a wire bug and a logic bug indistinguishable, so the wire moved and
 * the vocabulary did not.
 *
 * # What the facade has to reproduce, and how
 *
 * | socket.io | here |
 * |---|---|
 * | `handshake.auth.token` | the `hello` envelope's `data.token` (§3) |
 * | ack callbacks | `id` correlation: `{"type":"room","id":"7"}` → `{"type":"ack","id":"7"}` (§5) |
 * | automatic reconnect with backoff | {@link RelayWsSocket.scheduleRetry} |
 * | emits buffered while down | {@link RelayWsSocket.queue}, **bounded** — socket.io's is not |
 * | engine.io ping/pong liveness | a correlated `room` heartbeat; see {@link HEARTBEAT_SESSION_ID} |
 * | `"io server disconnect"` | a close after a terminal `revoked` / `fenced` event (§4.3) |
 * | `maxHttpBufferSize` overrun | the 1 MiB ceiling of §6, pre-flighted rather than suffered |
 *
 * # Two places this is deliberately *better* than what it replaces
 *
 * **The token is re-minted per attempt.** socket.io was handed one `auth.token` object at
 * construction by two of the three call sites, so every reconnect after that token's expiry
 * re-presented the expired credential and failed forever. {@link RelayWsSocketOptions.getToken} is
 * called before each attempt instead, which is what makes a reconnect after a long outage work.
 *
 * **The outbound queue is bounded.** socket.io buffers emits while disconnected without limit, so a
 * client that stays down while a session streams is an unbounded allocation. Here the queue is
 * capped in bytes and in messages and drops its oldest entries with a log line, which loses frames
 * the disconnect had already made undeliverable rather than the process.
 *
 * # Two things this costs, stated rather than hidden
 *
 * **The bound is a real loss of fidelity.** `RelayTransportClient` stays quiet through a transport
 * blip precisely because a buffered emit used to mean "nothing is lost"; past
 * {@link MAX_QUEUED_MESSAGES} or {@link MAX_QUEUED_BYTES} that is no longer true, and the layer
 * above is not told. It is still the better trade — the alternative is an unbounded allocation on a
 * client whose relay is down — and the loss is recoverable in the direction that matters, since a
 * viewer re-attaches with `fromSeq` and the daemon replays. The drop is logged loudly for the
 * direction that is not.
 *
 * **A `WebSocket` global is required.** socket.io-client carried its own Node transport; this uses
 * whatever `globalThis.WebSocket` is, which the browser has always had and Node has had unflagged
 * since 22.4 (the workspace floor is `node >= 22`). A runtime without one gets a named error at the
 * first attempt rather than a mysterious failure, and {@link RelayWsSocketOptions.webSocketFactory}
 * is the supported answer — pass the `ws` package's `WebSocket`, whose property-callback surface is
 * the one this file uses.
 */
import { MAX_RELAY_SOCKET_MESSAGE_BYTES } from "@cadre/protocol";
import { RelayCredentialRefusedError } from "./credential-refusal.js";

/** The path the raw ingress is served on (§1). Versioned in the path, not negotiated. */
export const RELAY_WS_PATH = "/relay/v1";

/** Correlation ids are echoed and therefore bounded (§2). Ours are short counters. */
export const MAX_CORRELATION_ID_LENGTH = 64;

/**
 * The sentinel session id the heartbeat leaves.
 *
 * The protocol defines **no** heartbeat, and neither relay implementation applies a read deadline —
 * so an idle connection is never timed out by the server, and a half-open TCP connection (the peer
 * vanished without a FIN) is invisible to a client that only ever reads. socket.io hid that: engine.io
 * pinged every 25 s and declared `ping timeout` after 20 s more, which is the mechanism a daemon with
 * no active session relied on to notice its uplink had died. Dropping socket.io without replacing it
 * would leave such a machine advertised online forever with nothing able to reach it.
 *
 * `room` is the only *acked* request on this protocol, and `session.leave` is the only room request
 * that is unconditionally authorized — "`session.leave` always succeeds" (§4.1) — so leaving a
 * session that was never joined is a no-op on the server and a genuine round trip for the client. A
 * machine principal may not send `room` at all and is answered `{"ok":false}` (§5's one deliberate
 * divergence), which is equally a round trip. One probe therefore works for both principal kinds on
 * both implementations, and neither of them mutates anything.
 */
export const HEARTBEAT_SESSION_ID = "cadre.keepalive";

/** socket.io's `pingInterval`. Kept so the liveness properties of the two wires match. */
export const HEARTBEAT_INTERVAL_MS = 25_000;
/** socket.io's `pingTimeout`. A probe unanswered for this long severs the connection. */
export const HEARTBEAT_TIMEOUT_MS = 20_000;
/**
 * How long {@link RelayWsSocket.resume}'s probe may go unanswered. Much shorter than the heartbeat's,
 * because it asks a narrower question at a moment the answer is usually "no": a phone that was
 * suspended has very likely lost this socket, and the user is looking at the screen waiting.
 */
export const RESUME_PROBE_TIMEOUT_MS = 3_000;

/** Reconnect backoff, doubling from {@link RETRY_BASE_MS} and jittered. */
export const RETRY_BASE_MS = 500;
export const RETRY_MAX_MS = 10_000;

/**
 * How long one attempt may take to reach `ready` before it is abandoned and retried.
 *
 * Not optional, and the failure it covers is not hypothetical: an HTTP server whose upgrade nobody
 * claims neither answers nor closes, so the WebSocket sits in CONNECTING forever and no `close`
 * event ever arrives to drive a redial. A relay mid-restart, a proxy holding the connection and a
 * mistyped path all look exactly like that. socket.io's equivalent is its `timeout` option, which
 * defaults to 20 s and which nothing here inherited.
 *
 * Comfortably above the relay's own 10 s handshake deadline (§3), so a refusal the relay is about
 * to send arrives as the coded close it is rather than as this timeout.
 */
export const CONNECT_TIMEOUT_MS = 20_000;

/**
 * How much may wait while the connection is down, in bytes and in messages.
 *
 * Both bounds are needed for the reason `live-ws.ts` needs both: a byte budget alone is not a bound
 * when a message can cost zero bytes, and a message count alone is not a bound when one message can
 * cost a megabyte.
 */
export const MAX_QUEUED_BYTES = 8 * 1024 * 1024;
export const MAX_QUEUED_MESSAGES = 512;

/** How many replies may be outstanding before the oldest is answered `{"ok":false}` and dropped. */
export const MAX_PENDING_ACKS = 256;

/** Close codes this client recognizes (§3, §6). */
export const RELAY_WS_CLOSE = {
  PROTOCOL: 4400,
  UNAUTHORIZED: 4401,
  /**
   * §3.1: the token was accepted and the proof of possession was not.
   *
   * The one refusal a close *code* identifies on its own, and — unlike `UNAUTHORIZED` — it is
   * **terminal here**. A 4401 may be an expired credential, so redialling with a freshly minted
   * token is the right move; a 4403 says this process does not hold the key its own token names,
   * and a fresh token is bound to the same key. Retrying it is the loop §11 warns about.
   */
  PROOF_FAILED: 4403,
  HANDSHAKE_TIMEOUT: 4408,
  /** Emitted by the WebSocket layer when a message exceeded the 1 MiB ceiling of §6. */
  TOO_LARGE: 1009,
} as const;

/**
 * The subset of `WebSocket` this client uses, in the property-callback style every implementation
 * shares: the browser's, Node's global (undici) and the `ws` package's.
 */
export interface RelayWebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type RelayWebSocketFactory = (url: string) => RelayWebSocketLike;

/** `WebSocket.OPEN`, spelled out rather than read off an instance that may be any implementation. */
const WS_OPEN = 1;

/**
 * The socket surface the three call sites use.
 *
 * A structural *subset* of socket.io's `Socket`, on purpose: an injected `Socket` still satisfies
 * it, so a test (or a deployment that needs the old wire for a transition) can pass one where a
 * factory is accepted, and this package keeps no compile-time dependency on socket.io.
 */
export interface RelaySocket {
  on(event: string, handler: (...args: never[]) => void): void;
  once(event: string, handler: (...args: never[]) => void): void;
  off(event: string, handler: (...args: never[]) => void): void;
  emit(event: string, payload?: unknown, ack?: (result: never) => void): void;
  /** Send a connection-local message without carrying it over to a new WebSocket. */
  emitUnbuffered?(event: string, payload?: unknown): void;
  connect(): void;
  disconnect(): void;
  /**
   * The page came back to the foreground: find out now whether the connection survived, rather
   * than at the next heartbeat. Optional, so a test's socket double need not have it.
   */
  resume?(probeTimeoutMs?: number): void;
}

/** A socket factory: the seam every call site injects in tests. */
export type RelaySocketFactory = (url: string, getToken: () => Promise<string>) => RelaySocket;

export interface RelayWsSocketOptions {
  /** The relay's HTTP origin, e.g. `https://relay.example`. The scheme and path are derived. */
  relayUrl: string;
  /** Supplies a valid token for this attempt; can reuse one until near expiry. */
  getToken: () => Promise<string>;
  /** Invalidate only the credential presented on a socket that the relay refused with 4401. */
  onUnauthorized?: (token: string) => void;
  /**
   * Answers §3.1's proof-of-possession challenge, for a **machine** principal only.
   *
   * A `kind:"machine"` token carries `cnf.jkt`, the thumbprint of the machine's enrolment key, and
   * the relay makes the connecting peer sign a fresh nonce with that key before it will admit the
   * connection (issue #153). A user principal is never challenged, which is why this is optional
   * and why every first-party caller of this socket omits it: a browser and the desktop app connect
   * as people, and there is no machine key in a page.
   *
   * It is here rather than absent because this socket is a *client of the protocol*, and a client
   * that cannot complete a machine handshake does not implement §3. Omitting it and receiving a
   * challenge is a configuration error, not a protocol one, so the attempt fails with a message
   * saying exactly that instead of waiting out the connect timeout.
   *
   * The returned key must be base64 in the **standard, padded** alphabet — the spelling the machine
   * was enrolled with — and the signature must cover the transcript
   * `"cadre-relay-pop:v1:" + machineId + ":" + nonce`, where `machineId` is the caller's own.
   */
  signPossessionChallenge?: (nonce: string) => Promise<{ publicKey: string; signature: string }>;
  /** Defaults to `globalThis.WebSocket`. */
  webSocketFactory?: RelayWebSocketFactory;
  /** Structured telemetry sink. Default: `console.error`. */
  log?: (line: string) => void;
  retry?: { baseMs?: number; maxMs?: number };
  /** See {@link CONNECT_TIMEOUT_MS}. */
  connectTimeoutMs?: number;
  /** `false` disables the liveness probe entirely. */
  heartbeat?: { intervalMs?: number; timeoutMs?: number } | false;
  /** Start connecting immediately. Default true, matching socket.io's `autoConnect`. */
  autoConnect?: boolean;
}

type Handler = (...args: never[]) => void;

/** One decoded inbound envelope. `data` is not validated here; the call sites own their schemas. */
type Envelope = { type: string; id?: string; data?: unknown };

const decodeEnvelope = (raw: string): Envelope | null => {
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
    ...(candidate.id === undefined ? {} : { id: candidate.id }),
    data: candidate.data,
  };
};

/** `type`, `id`, `data`, with `id` disappearing when absent — the key order the ceiling was measured against. */
const encodeEnvelope = (envelope: Envelope): string =>
  JSON.stringify({ type: envelope.type, id: envelope.id, data: envelope.data });

const utf8ByteLength = (value: string): number => {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; index += 1; }
    else bytes += 3;
  }
  return bytes;
};

/**
 * `http(s)://host/base` → `ws(s)://host/base/relay/v1`.
 *
 * Built with `URL` rather than string surgery so a relay served under a path prefix behind a proxy
 * keeps that prefix, and so a trailing slash is not turned into `//relay/v1`.
 */
export const relayWsUrl = (relayUrl: string): string => {
  const url = new URL(relayUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : url.protocol === "http:" ? "ws:" : url.protocol;
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${RELAY_WS_PATH}`;
  url.search = ""; // the token never goes in the query string (§1)
  url.hash = "";
  return url.toString();
};

/**
 * Events this client raises locally rather than reading off the wire. Names are socket.io's, and
 * so are the `disconnect` reasons, because the call sites branch on the exact strings.
 */
const LOCAL_EVENTS = new Set(["connect", "connect_error", "disconnect"]);

/** A close after one of these has been delivered is the relay evicting us, not a blip (§4.3). */
const TERMINAL_EVENTS = new Set(["revoked", "fenced"]);

class RelayWsSocket implements RelaySocket {
  private ws?: RelayWebSocketLike;
  private readonly listeners = new Map<string, Set<Handler>>();
  private readonly onceHandlers = new Map<string, Map<Handler, Handler>>();
  /**
   * Outstanding acks, keyed by the correlation id that will resolve them.
   *
   * A map and not a queue, because §5 makes no ordering promise: the relay's `room` handler is
   * asynchronous (it reads the store), two joins can be answered out of order, and resolving "the
   * oldest waiter" on whichever ack arrives first would hand a `machine.join` verdict to a
   * `session.join` caller. Correlation is the whole mechanism; matching on anything else is a bug
   * that only shows up under concurrency.
   */
  private readonly pendingAcks = new Map<string, { resolve: (result: unknown) => void; text: string }>();
  private queue: ({ text: string; bytes: number } | undefined)[] = [];
  private queueHead = 0;
  private queuedBytes = 0;
  private nextId = 0;
  private ready = false;
  /** Whether any attempt ever reached `ready`: a refusal after that is an eviction to announce. */
  private everReady = false;
  private closedByCaller = false;
  private terminal = false;
  private connecting = false;
  private attempts = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private heartbeatDeadline?: ReturnType<typeof setTimeout>;
  /** The correlation id of the probe {@link heartbeatDeadline} is waiting on, so it can be retracted. */
  private heartbeatProbeId?: string;
  private connectDeadline?: ReturnType<typeof setTimeout>;
  /** Set while a handshake is in flight, so a stale socket's callbacks are ignored. */
  private generation = 0;

  constructor(private readonly options: RelayWsSocketOptions) {
    if (options.autoConnect !== false) this.connect();
  }

  get connected(): boolean {
    return this.ready;
  }

  on(event: string, handler: Handler): void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(handler);
  }

  once(event: string, handler: Handler): void {
    let wrappers = this.onceHandlers.get(event);
    if (!wrappers) {
      wrappers = new Map();
      this.onceHandlers.set(event, wrappers);
    }
    if (wrappers.has(handler)) return;
    const wrapper = ((...args: never[]) => {
      if (this.onceHandlers.get(event)?.get(handler) !== wrapper) return;
      this.removeOnceHandler(event, handler);
      handler(...args);
    }) as Handler;
    wrappers.set(handler, wrapper);
    this.on(event, wrapper);
  }

  off(event: string, handler: Handler): void {
    this.listeners.get(event)?.delete(handler);
    this.removeOnceHandler(event, handler);
  }

  private removeOnceHandler(event: string, handler: Handler): void {
    const wrappers = this.onceHandlers.get(event);
    const wrapper = wrappers?.get(handler);
    if (!wrappers || !wrapper) return;
    this.listeners.get(event)?.delete(wrapper);
    wrappers.delete(handler);
    if (wrappers.size === 0) this.onceHandlers.delete(event);
  }

  /**
   * Send one envelope, correlating a reply when an ack callback is supplied.
   *
   * Fire-and-forget for `frame`, `signal` and `uplink` (§5: "the only acked request is `room`"), so
   * those carry no `id` at all — an id the relay would echo for nothing is bytes against a ceiling
   * that matters.
   */
  emit(event: string, payload?: unknown, ack?: (result: never) => void): void {
    this.request(event, payload, ack as ((result: unknown) => void) | undefined);
  }

  emitUnbuffered(event: string, payload?: unknown): void {
    if (this.ready) this.request(event, payload, undefined, false);
  }

  /** {@link emit}, returning the correlation id it minted so an internal caller can retract it. */
  private request(event: string, payload?: unknown, ack?: (result: unknown) => void, buffer = true): string | undefined {
    const envelope: Envelope = { type: event, data: payload };
    const id = ack ? String((this.nextId += 1)) : undefined;
    if (id !== undefined) envelope.id = id;
    let text: string;
    try {
      text = encodeEnvelope(envelope);
    } catch (err) {
      this.log(`[cadre:relay-ws] could not serialize a ${event} message: ${String(err)}`);
      return undefined;
    }
    // Fast path: every UTF-16 code unit encodes to at most 3 UTF-8 bytes, so strings shorter than
    // a third of the ceiling cannot exceed it and need no char-by-char UTF-8 scan while ready.
    const bytes = text.length * 3 <= MAX_RELAY_SOCKET_MESSAGE_BYTES && this.ready
      ? text.length
      : utf8ByteLength(text);
    if (bytes > MAX_RELAY_SOCKET_MESSAGE_BYTES) {
      // Pre-flighted rather than suffered. §6's ceiling is answered with close 1009, which takes
      // every other session on this connection down with it and costs a full redial — a per-message
      // problem paid for with a per-connection failure. Callers size their payloads against
      // MAX_RELAY_FRAME_BYTES already; this is the backstop for the ones that did not.
      this.log(
        `[cadre:relay-ws] refused to send a ${bytes}-byte ${event} message: over the ` +
        `${MAX_RELAY_SOCKET_MESSAGE_BYTES}-byte relay ceiling. Dropped rather than sent, because ` +
        `the relay answers an oversized message by closing the connection.`,
      );
      ack?.({ ok: false });
      return undefined;
    }
    if (id !== undefined && ack) {
      // An awaited request is held by its correlation id rather than pushed onto the outbound
      // queue, because the two need different recovery. A queued `frame` is re-sent once and
      // forgotten; a request whose reply someone is awaiting must be re-sent on **every**
      // reconnect until it is answered, or a connection that died between the send and the ack
      // would leave `connect()` waiting for a reply that can no longer arrive. `resendPending`
      // is that, and it is why the text is kept beside the resolver.
      this.rememberPending(id, ack, text);
      if (this.ready) this.trySend(text);
      return id;
    }
    if (buffer) this.write(text, bytes);
    else this.trySend(text);
    return undefined;
  }

  /** Idempotent: a second call while a connection or a retry is pending does nothing. */
  connect(): void {
    this.closedByCaller = false;
    // An explicit `connect()` clears the terminal mark. `revoked`/`fenced` stop the *automatic*
    // redial, which is the point of them; leaving the flag set would additionally make a caller's
    // deliberate reconnect come up in a state where its next ordinary network blip is reported as
    // `"io server disconnect"` and never retried.
    this.terminal = false;
    if (this.connecting || this.ready || this.retryTimer !== undefined) return;
    void this.open();
  }

  disconnect(): void {
    this.closedByCaller = true;
    this.clearRetry();
    this.stopHeartbeat();
    if (this.connectDeadline !== undefined) clearTimeout(this.connectDeadline);
    this.connectDeadline = undefined;
    this.generation += 1;
    const socket = this.ws;
    this.ws = undefined;
    const wasReady = this.ready;
    this.ready = false;
    this.connecting = false;
    if (socket) this.closeSocket(socket);
    // Resolved rather than abandoned: a caller awaiting a `room` ack when the app tears the
    // connection down would otherwise wait for a reply that can no longer arrive. `ok: false` is
    // the same shape a denial has, and every call site already treats it as "did not join".
    this.settlePendingAcks();
    if (wasReady) this.emitLocal("disconnect", "io client disconnect");
  }

  /**
   * The page has come back to the foreground: answer "is this connection alive?" now, within
   * {@link RESUME_PROBE_TIMEOUT_MS}, instead of whenever the heartbeat next gets to it.
   *
   * A backgrounded phone suspends this page's timers and its OS kills the socket soon after, so on
   * resume the heartbeat is the wrong tool three ways: its next probe may be 25s away, its deadline
   * is 20s, and it does nothing at all unless the socket still believes it is `ready`. Each state
   * gets the one action that ends the wait soonest:
   *
   * - **ready** — probe now on the short deadline, replacing any probe already outstanding (that one
   *   was armed on the long deadline, possibly before the suspension). An answer means the socket
   *   is fine and nothing else happens; silence severs it into the ordinary reconnect path.
   * - **waiting to retry** — the backoff was sized for a relay that was down, not for a page that
   *   was asleep. Dial now, with the backoff reset.
   * - **connecting** — an attempt started before the suspension is likely talking to a socket that
   *   no longer exists. Abandon it and dial again.
   *
   * A connection the caller closed, or the relay refused for good, stays as it is.
   */
  resume(probeTimeoutMs: number = RESUME_PROBE_TIMEOUT_MS): void {
    if (this.closedByCaller || this.terminal) return;
    if (this.ready) {
      this.retractProbe();
      this.probe(probeTimeoutMs);
      return;
    }
    if (this.retryTimer !== undefined) {
      this.clearRetry();
      this.attempts = 0;
      void this.open();
      return;
    }
    if (this.connecting) {
      // `open` bumps the generation, which is what makes the abandoned attempt's callbacks -
      // including a `getToken` still in flight - fall silent.
      const stalled = this.ws;
      this.ws = undefined;
      if (stalled) this.closeSocket(stalled);
      if (this.connectDeadline !== undefined) clearTimeout(this.connectDeadline);
      this.connectDeadline = undefined;
      this.attempts = 0;
      void this.open();
    }
  }

  // --- connection lifecycle -------------------------------------------------

  private async open(): Promise<void> {
    this.connecting = true;
    const generation = (this.generation += 1);

    /**
     * The deadline covers the **whole** attempt, starting here.
     *
     * It used to be armed after `getToken()` resolved, and that left the one hole it exists to
     * close: `relayAuthenticate` is a bare `fetch` with no timeout, so a relay whose
     * `/auth/challenge` accepts the connection and never answers parks this `await` forever. No
     * socket is ever built, `onSocketClosed` never runs, no retry is scheduled — and because
     * `connecting` stays true, every later `connect()` is a no-op. The client is then wedged for
     * the life of the process with nothing logged.
     */
    if (this.connectDeadline !== undefined) clearTimeout(this.connectDeadline);
    const timeoutMs = this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.connectDeadline = setTimeout(() => {
      this.connectDeadline = undefined;
      if (generation !== this.generation || this.ready) return;
      this.log(`[cadre:relay-ws] no ready in ${timeoutMs}ms - abandoning this attempt.`);
      const stalled = this.ws;
      if (stalled) this.closeSocket(stalled);
      this.onSocketClosed(generation, 1006, "connect timeout");
    }, timeoutMs);
    (this.connectDeadline as unknown as { unref?: () => void }).unref?.();

    let token: string;
    try {
      token = await this.options.getToken();
    } catch (err) {
      if (generation !== this.generation) return;
      if (err instanceof RelayCredentialRefusedError) {
        /*
         * Terminal, like a failed proof (4403): the relay answered and said this key will never mint
         * a token (#203 §F), so a redial every interval would only ask again. Emitted as the typed
         * error itself so a subscriber can say "revoked" rather than "connect failed". An explicit
         * `connect()` clears the mark, as for every terminal stop.
         */
        this.terminal = true;
        this.connecting = false;
        if (this.connectDeadline !== undefined) clearTimeout(this.connectDeadline);
        this.connectDeadline = undefined;
        this.log(`[cadre:relay-ws] ${err.message}. Not retrying: the relay refused this key for good.`);
        // A connection that was up before is now gone for good, which callers hear the way they
        // hear every other terminal stop - or a session transport would hold on to a "connected"
        // client whose socket will never come back. Before the typed error, so a subscriber that
        // reads both ends on the refusal's answer.
        if (this.everReady) {
          this.settlePendingAcks();
          this.emitLocal("disconnect", "io server disconnect");
        }
        this.emitLocal("connect_error", err);
        return;
      }
      this.onAttemptFailed(generation, `relay auth failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (generation !== this.generation || this.closedByCaller) return;

    const factory = this.options.webSocketFactory ?? defaultWebSocketFactory;
    let socket: RelayWebSocketLike;
    try {
      socket = factory(relayWsUrl(this.options.relayUrl));
    } catch (err) {
      this.onAttemptFailed(generation, `relay connect failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this.ws = socket;

    socket.onopen = () => {
      if (generation !== this.generation) return;
      // The credential goes in the first message, never in the URL (§1). `id` is echoed on `ready`,
      // which is how the handshake is awaited exactly as an ack is.
      try {
        socket.send(encodeEnvelope({ type: "hello", id: "h", data: { token } }));
      } catch (err) {
        // Detached *first*: without it this socket's own `onclose` still fires later and runs the
        // teardown a second time — a duplicate `connect_error` and a duplicate redial for one
        // failed attempt.
        this.closeSocket(socket);
        this.onSocketClosed(generation, 1006, `hello failed: ${String(err)}`);
      }
    };
    socket.onmessage = (event) => {
      if (generation !== this.generation) return;
      const data = event.data;
      // Binary is never valid on this seam (§7); a relay does not send it and this ignores it.
      if (typeof data !== "string") return;
      this.onMessage(generation, data);
    };
    socket.onerror = () => {
      // Deliberately empty. Every WebSocket error is followed by a close, and `onclose` is where
      // one reason is produced — reacting here as well would double every retry.
    };
    socket.onclose = (event) => this.onSocketClosed(generation, event.code, event.reason, token);
  }

  private onMessage(generation: number, raw: string): void {
    const envelope = decodeEnvelope(raw);
    // Ignored, never fatal: §2 drops a malformed message and leaves the connection alone.
    if (envelope === null) return;

    if (envelope.type === "ready") {
      this.onReady();
      return;
    }
    if (envelope.type === "challenge") {
      void this.answerChallenge(generation, envelope);
      return;
    }
    if (envelope.type === "ack") {
      if (envelope.id === undefined) return;
      const pending = this.pendingAcks.get(envelope.id);
      // An ack for an id we are not waiting on is dropped, not applied to the nearest waiter.
      if (pending === undefined) return;
      this.pendingAcks.delete(envelope.id);
      pending.resolve(envelope.data);
      return;
    }
    if (TERMINAL_EVENTS.has(envelope.type)) {
      // §4.3: the relay writes the event and then closes. Recording it here is what lets the close
      // that follows be reported as `"io server disconnect"` — the one reason the call sites treat
      // as final — rather than as a blip they would redial into forever.
      this.terminal = true;
    }
    if (LOCAL_EVENTS.has(envelope.type)) return; // a relay must not forge our lifecycle events
    this.emitLocal(envelope.type, envelope.data);
  }

  /**
   * Sign the relay's nonce and send the `proof` (§3.1).
   *
   * The relay reads exactly one message after a challenge and closes `4403` on anything else, so
   * this is written straight to the socket rather than queued — the queue is drained on `ready`,
   * which is precisely what this is a precondition of.
   *
   * A missing signer and a signer that throws are one outcome, and it is **terminal**: neither is
   * a relay this client could reach on a later attempt, they are this process being unable to
   * prove what it claims to be, and redialling produces the identical failure at 30-second
   * intervals with nothing in the log but a connect error. Marked terminal here rather than left
   * to `onSocketClosed`, because there is no close code to classify — the socket was never
   * refused, this client gave up on it. A challenge with no nonce is *not* terminal: that is a
   * relay speaking something this client does not understand, which a redial may find fixed.
   */
  private async answerChallenge(generation: number, envelope: Envelope): Promise<void> {
    const nonce = (envelope.data as { nonce?: unknown } | undefined)?.nonce;
    const sign = this.options.signPossessionChallenge;
    const fail = (why: string, terminal: boolean): void => {
      if (generation !== this.generation) return;
      if (terminal) this.terminal = true;
      const socket = this.ws;
      if (socket) this.closeSocket(socket);
      this.onSocketClosed(generation, 1006, why);
    };
    if (typeof nonce !== "string" || nonce === "") {
      fail("the relay's possession challenge carried no nonce", false);
      return;
    }
    if (sign === undefined) {
      fail(
        "the relay asked this connection to prove possession of a machine key, and no " +
          "signPossessionChallenge was configured - this socket is authenticating as a machine " +
          "with no key to answer with",
        true,
      );
      return;
    }
    let proof: { publicKey: string; signature: string };
    try {
      proof = await sign(nonce);
    } catch (err) {
      fail(`signing the possession challenge failed: ${err instanceof Error ? err.message : String(err)}`, true);
      return;
    }
    if (generation !== this.generation) return; // the attempt was abandoned while signing
    const socket = this.ws;
    if (!socket) return;
    try {
      socket.send(encodeEnvelope({ type: "proof", id: envelope.id ?? "h", data: proof }));
    } catch (err) {
      this.closeSocket(socket);
      this.onSocketClosed(generation, 1006, `proof failed: ${String(err)}`);
    }
  }

  private onReady(): void {
    if (this.ready) return; // a duplicated `ready` is not a second connection
    this.ready = true;
    this.everReady = true;
    this.connecting = false;
    this.attempts = 0;
    this.startHeartbeat();
    /**
     * Order: outstanding requests, then `connect`, then the queue. Every part of that is load-bearing.
     *
     * Rooms are per *connection* (§8), and a `frame` from a connection that is not in the matching
     * room is dropped **in silence** (§4.1). So everything that re-establishes membership has to be
     * on the wire before anything that depends on it: the requests still awaiting a reply first
     * (they are the joins whose acks a caller is blocked on), then `connect`, which is where every
     * call site re-issues its own joins, and only then the frames that were buffered while the
     * connection was down.
     *
     * This is deliberately **not** socket.io's order — its `onconnect` drains the buffer and *then*
     * raises `connect`, so a queued frame was written before the re-join it needed and the relay
     * dropped it. Reproducing that bug for the sake of parity would be the wrong kind of fidelity.
     *
     * One race is left and cannot be closed from here: the relay authorizes a join with
     * asynchronous store reads, so a frame written immediately after a join can still be processed
     * before the join completes. Closing it means gating the frame on the *ack*, which is what
     * `RelayTransportClient.send` already does for an attach — a decision that belongs to the layer
     * that knows which frame needs which room, not to this one.
     */
    this.resendPending();
    this.emitLocal("connect");
    this.flushQueue();
  }

  /** An attempt that failed before a socket existed: no close is coming, so this stands in for one. */
  private onAttemptFailed(generation: number, message: string): void {
    if (generation !== this.generation) return;
    this.connecting = false;
    if (this.connectDeadline !== undefined) clearTimeout(this.connectDeadline);
    this.connectDeadline = undefined;
    this.emitLocal("connect_error", new Error(message));
    this.scheduleRetry();
  }

  private onSocketClosed(generation: number, code: number, reason: string, token?: string): void {
    if (generation !== this.generation) return;
    const wasReady = this.ready;
    this.ready = false;
    this.connecting = false;
    this.ws = undefined;
    this.stopHeartbeat();
    if (this.connectDeadline !== undefined) clearTimeout(this.connectDeadline);
    this.connectDeadline = undefined;

    if (this.closedByCaller) return;

    if (code === RELAY_WS_CLOSE.TOO_LARGE) {
      // Not a generic disconnect: it says a message this client sent exceeded §6's ceiling, and it
      // took every session on the connection with it. Loud, because `emit`'s pre-flight is supposed
      // to make this unreachable — reaching it means something wrote past the guard.
      this.log(
        `[cadre:relay-ws] the relay closed this connection with 1009: a message exceeded the ` +
        `${MAX_RELAY_SOCKET_MESSAGE_BYTES}-byte ceiling. Reconnecting; the offending message is lost.`,
      );
    } else if (code === RELAY_WS_CLOSE.PROTOCOL) {
      this.log(`[cadre:relay-ws] the relay refused this connection as a protocol violation (4400${reason ? `: ${reason}` : ""}).`);
    } else if (code === RELAY_WS_CLOSE.UNAUTHORIZED) {
      if (token !== undefined) this.options.onUnauthorized?.(token);
      this.log(`[cadre:relay-ws] the relay refused this connection's token (4401). Retrying with a freshly minted one.`);
    } else if (code === RELAY_WS_CLOSE.PROOF_FAILED) {
      // Terminal by the *code*, which is the one place this client classifies a close that way.
      // §4.3's evictions are recognised by their event because their close is 1000; this one has a
      // code of its own precisely so it need not be, and a fresh token cannot help it.
      this.terminal = true;
      this.log(
        `[cadre:relay-ws] the relay accepted this connection's token and refused its proof of ` +
        `possession (4403${reason ? `: ${reason}` : ""}). Not retrying: this process is not signing ` +
        `with the key its own machine token is bound to.`,
      );
    }

    if (this.terminal) {
      // The relay evicted this principal and said so first. socket.io's name for that is the one
      // reason a caller must not redial through, and the call sites tear down on exactly it.
      this.settlePendingAcks();
      this.emitLocal("disconnect", "io server disconnect");
      if (!wasReady) this.emitLocal("connect_error", new Error(`relay connect refused: ${reason || `close ${code}`}`));
      return;
    }

    if (wasReady) {
      this.emitLocal("disconnect", closeReason(code));
    } else {
      this.emitLocal("connect_error", new Error(`relay connect failed: close ${code}${reason ? ` (${reason})` : ""}`));
    }
    this.scheduleRetry();
  }

  /**
   * Reconnect, forever, with jittered exponential backoff.
   *
   * Never gives up, and that is the requirement rather than an oversight: a relay restart, a laptop
   * lid and an expired token are all indistinguishable from here, and a client that stopped trying
   * would leave a machine advertised online with nothing able to reach it until a human noticed.
   * The jitter matters at the other end of the same event — every client of a relay that just
   * restarted would otherwise redial in lockstep.
   */
  private scheduleRetry(): void {
    // `connecting`/`ready` are checked here *and* in the timer, not because one is redundant but
    // because the two guard different races. `onSocketClosed` raises `disconnect` before it gets
    // here, so a subscriber that calls `connect()` from that handler has already started an
    // attempt by the time this runs — and between scheduling and firing, an attempt can succeed.
    // Without both checks a lifecycle handler that redials produces two concurrent attempts, the
    // second of which invalidates the first's generation and abandons a connection that was fine.
    if (this.closedByCaller || this.terminal || this.retryTimer !== undefined) return;
    if (this.connecting || this.ready) return;
    const base = this.options.retry?.baseMs ?? RETRY_BASE_MS;
    const max = this.options.retry?.maxMs ?? RETRY_MAX_MS;
    const backoff = Math.min(base * 2 ** this.attempts, max);
    this.attempts += 1;
    const delay = backoff / 2 + Math.random() * (backoff / 2);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.closedByCaller || this.terminal || this.connecting || this.ready) return;
      void this.open();
    }, delay);
  }

  private clearRetry(): void {
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  // --- liveness -------------------------------------------------------------

  private startHeartbeat(): void {
    const config = this.options.heartbeat;
    if (config === false) return;
    const interval = config?.intervalMs ?? HEARTBEAT_INTERVAL_MS;
    const timeout = config?.timeoutMs ?? HEARTBEAT_TIMEOUT_MS;
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => this.probe(timeout), interval);
    // `unref` where it exists: a heartbeat must not be the reason a Node process refuses to exit.
    (this.heartbeatTimer as unknown as { unref?: () => void }).unref?.();
  }

  private probe(timeoutMs: number): void {
    if (!this.ready) return;
    // One probe in flight at a time. Without this, an interval shorter than the timeout rearms the
    // deadline before it can fire, so the check that exists to *detect* a peer that stopped
    // answering is precisely the configuration under which it never fires. The defaults happen not
    // to hit it; a caller tuning them would, silently.
    if (this.heartbeatDeadline !== undefined) return;
    let answered = false;
    /**
     * The deadline this probe owns, compared by identity before anything is cleared.
     *
     * A late ack for a *previous* probe used to clear `this.heartbeatDeadline` unconditionally —
     * and since a timed-out probe's request is re-sent on the next connection, that late ack is a
     * thing that happens. It would cancel the current probe's deadline, so a connection that then
     * stopped answering would never be declared dead: the one failure the heartbeat exists to
     * catch, disarmed by the heartbeat.
     */
    let deadline: ReturnType<typeof setTimeout> | undefined;
    // A correlated `room` request. See HEARTBEAT_SESSION_ID for why leaving a session that was
    // never joined is the right probe on both principal kinds and both relay implementations.
    const id = this.request("room", { type: "session.leave", sessionId: HEARTBEAT_SESSION_ID }, () => {
      answered = true;
      if (deadline === undefined || this.heartbeatDeadline !== deadline) return;
      clearTimeout(deadline);
      this.heartbeatDeadline = undefined;
      this.heartbeatProbeId = undefined;
    });
    if (answered) return; // resolved synchronously (an already-severed socket): nothing to wait on
    deadline = setTimeout(() => {
      this.heartbeatDeadline = undefined;
      this.heartbeatProbeId = undefined;
      // Retracted, not left outstanding: a probe nobody is waiting for any more must not be
      // re-sent on every subsequent reconnect, nor occupy a slot in a map that evicts at 256.
      if (id !== undefined) this.pendingAcks.delete(id);
      if (answered || !this.ready) return;
      this.log(`[cadre:relay-ws] no answer to the liveness probe in ${timeoutMs}ms - treating this connection as dead.`);
      const socket = this.ws;
      // Severed rather than waited on. The point of the probe is a connection that will never
      // report its own death; closing locally is what turns it into a reconnect.
      if (socket) {
        this.closeSocket(socket);
        // A half-open socket may never raise `close`, so the teardown is driven from here.
        this.onSocketClosed(this.generation, 1006, "ping timeout");
      }
    }, timeoutMs);
    this.heartbeatDeadline = deadline;
    this.heartbeatProbeId = id;
    (this.heartbeatDeadline as unknown as { unref?: () => void }).unref?.();
  }

  /** Withdraw the outstanding probe, if any: its deadline, and its request from the resend set. */
  private retractProbe(): void {
    if (this.heartbeatDeadline !== undefined) clearTimeout(this.heartbeatDeadline);
    this.heartbeatDeadline = undefined;
    if (this.heartbeatProbeId !== undefined) this.pendingAcks.delete(this.heartbeatProbeId);
    this.heartbeatProbeId = undefined;
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    this.retractProbe();
  }

  // --- plumbing -------------------------------------------------------------

  private write(text: string, bytes: number): void {
    if (this.ready && this.trySend(text)) return;
    // Raced the close, or was never up. Queued for the reconnect, which is what socket.io did with
    // an emit that landed on a dying transport.
    this.enqueue(text, bytes);
  }

  /**
   * One write, reporting whether it actually went anywhere.
   *
   * The `readyState` check is not belt-and-braces. `WebSocket.send` only *throws* while the socket
   * is CONNECTING; in CLOSING or CLOSED it adds to `bufferedAmount` and returns normally, so a
   * message written between the transport starting to close and `onclose` arriving would be
   * reported as sent and silently discarded — precisely the window a reconnecting client spends
   * most of its failures in.
   */
  private trySend(text: string): boolean {
    const socket = this.ws;
    if (!socket || socket.readyState !== WS_OPEN) return false;
    try {
      socket.send(text);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Record a request whose reply a caller is awaiting, evicting the oldest if too many pile up.
   *
   * The cap is not decoration: a relay that answered a `room` and then stopped, or a client that
   * emitted acks in a loop, would otherwise grow this map for the life of the process. Eviction
   * answers `{"ok":false}` rather than dropping silently, because a caller waiting on a promise
   * that will never settle is the failure this whole mechanism exists to avoid.
   */
  private rememberPending(id: string, resolve: (result: unknown) => void, text: string): void {
    while (this.pendingAcks.size >= MAX_PENDING_ACKS) {
      const oldest = this.pendingAcks.keys().next();
      if (oldest.done === true) break;
      const evicted = this.pendingAcks.get(oldest.value);
      this.pendingAcks.delete(oldest.value);
      this.log(`[cadre:relay-ws] gave up on correlation id ${oldest.value}: more than ${MAX_PENDING_ACKS} replies outstanding.`);
      try {
        evicted?.resolve({ ok: false });
      } catch { /* a caller's problem, not this connection's */ }
    }
    this.pendingAcks.set(id, { resolve, text });
  }

  /**
   * Re-send every request still waiting for a reply.
   *
   * Safe to repeat because of what a `room` request is: a join is idempotent per (connection,
   * session) — `live-core.ts` says so explicitly and counts a retried join once — and a `leave` of
   * a room this connection is not in is a no-op. Nothing here mutates anything a second time.
   *
   * It runs before the outbound queue is flushed so awaited joins can establish membership
   * before buffered frames arrive.
   */
  private resendPending(): void {
    for (const pending of this.pendingAcks.values()) this.trySend(pending.text);
  }

  private enqueue(text: string, bytes: number): void {
    const exactBytes = text.length * 3 <= MAX_RELAY_SOCKET_MESSAGE_BYTES ? utf8ByteLength(text) : bytes;
    this.queue.push({ text, bytes: exactBytes });
    this.queuedBytes += exactBytes;
    let dropped = 0;
    while ((this.queue.length - this.queueHead) > MAX_QUEUED_MESSAGES || this.queuedBytes > MAX_QUEUED_BYTES) {
      const oldest = this.queue[this.queueHead];
      if (oldest === undefined) break;
      this.queue[this.queueHead] = undefined;
      this.queueHead += 1;
      this.queuedBytes -= oldest.bytes;
      dropped += 1;
    }
    if (this.queueHead > 64 && this.queueHead * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.queueHead);
      this.queueHead = 0;
    }
    if (dropped > 0) {
      this.log(
        `[cadre:relay-ws] dropped ${dropped} queued message(s) while disconnected: the queue is ` +
        `capped at ${MAX_QUEUED_MESSAGES} messages / ${MAX_QUEUED_BYTES} bytes.`,
      );
    }
  }

  private flushQueue(): void {
    const socket = this.ws;
    if (!socket) return;
    const generation = this.generation;
    while (this.ready && this.ws === socket && this.generation === generation) {
      const item = this.queue[this.queueHead];
      if (!item) {
        this.queue = [];
        this.queueHead = 0;
        return;
      }
      if (!this.trySend(item.text)) {
        // Keep the failed write and its suffix for the next connection.
        if (this.ws === socket && this.generation === generation) {
          this.closeSocket(socket);
          this.onSocketClosed(generation, 1006, "queue write failed");
        }
        return;
      }
      if (this.queue[this.queueHead] === item) {
        this.queue[this.queueHead] = undefined;
        this.queueHead += 1;
        this.queuedBytes -= item.bytes;
      }
    }
  }

  /** Answer every outstanding ack with a denial, so nothing waits on a reply that cannot come. */
  private settlePendingAcks(): void {
    const pending = [...this.pendingAcks.values()];
    this.pendingAcks.clear();
    for (const entry of pending) {
      try {
        entry.resolve({ ok: false });
      } catch { /* a caller's problem, not this connection's */ }
    }
  }

  /**
   * Detach and close one socket.
   *
   * **All four callbacks are cleared, `onclose` included.** The liveness probe closes a socket it
   * has already declared dead and then drives the teardown itself, because a half-open connection
   * may never raise `close` at all; leaving `onclose` attached would mean the teardown runs twice
   * on the sockets that do raise it, which is a second `disconnect` event and a second redial.
   */
  private closeSocket(socket: RelayWebSocketLike): void {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close(1000, "client closed");
    } catch { /* already gone */ }
  }

  private emitLocal(event: string, ...args: unknown[]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const handler of [...set]) {
      try {
        (handler as (...a: unknown[]) => void)(...args);
      } catch (err) {
        this.log(`[cadre:relay-ws] a ${event} handler threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private log(line: string): void {
    (this.options.log ?? ((text: string) => console.error(text)))(line);
  }
}

/**
 * socket.io's `disconnect` reasons, for the codes this wire produces.
 *
 * Only `"io server disconnect"` is load-bearing (the call sites tear down on it and nothing else),
 * and it is never produced here — it belongs to the terminal path in {@link RelayWsSocket}. The
 * rest are informational and chosen to read the way the old logs read.
 */
const closeReason = (code: number): string => {
  if (code === RELAY_WS_CLOSE.TOO_LARGE) return "message too large";
  if (code === RELAY_WS_CLOSE.UNAUTHORIZED) return "unauthorized";
  if (code === RELAY_WS_CLOSE.PROTOCOL) return "protocol error";
  if (code === RELAY_WS_CLOSE.HANDSHAKE_TIMEOUT) return "handshake timeout";
  return "transport close";
};

const defaultWebSocketFactory: RelayWebSocketFactory = (url) => {
  const ctor = (globalThis as { WebSocket?: new (url: string) => RelayWebSocketLike }).WebSocket;
  if (ctor === undefined) {
    throw new Error(
      "no WebSocket implementation: this runtime has no global WebSocket, so a webSocketFactory must be supplied",
    );
  }
  return new ctor(url);
};

/**
 * Open a relay connection speaking the raw protocol.
 *
 * The returned object is what every call site holds where it used to hold a socket.io `Socket`.
 */
export const createRelayWsSocket = (options: RelayWsSocketOptions): RelaySocket & { readonly connected: boolean } =>
  new RelayWsSocket(options);
