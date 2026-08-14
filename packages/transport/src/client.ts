import { PROTOCOL_MISMATCH_CLOSE_CODE, PROTOCOL_MISMATCH_HINT, type BinaryFrameHeaderMsg, type ClientCommandMsg, type DaemonEventMsg, type DaemonProtocolMismatchMsg } from "@cadre/protocol";
import { decodeBinaryFrame, encodeBinaryFrame, toBytes, toBytesAsync } from "./binary-frame.js";
import { decodeDaemonFrame, encodeFrame } from "./frame.js";
import type { BinaryFrameMessage } from "./host.js";
import type { TransportCloseInfo, TransportInfo } from "./session-transport.js";

type EventHandler = (event: DaemonEventMsg) => void;
type BinaryHandler = (frame: BinaryFrameMessage) => void;
type CloseHandler = (info: TransportCloseInfo) => void;

/** Structural subset of the WebSocket API the client uses (keeps us off the global WebSocket type). */
export interface ClientSocket {
  /**
   * Text frames only, deliberately. Every real WebSocket — `ws` and the browser's — takes bytes on
   * this same method, but widening the declared type to `string | Uint8Array` would retype the
   * parameter of every structural fake in the tree, breaking code this change is not allowed to
   * touch for a signature none of those fakes needs. {@link TransportClient.sendBinary} narrows to
   * {@link BinaryCapableSocket} at the one call site that sends bytes.
   */
  send(data: string): void;
  close(): void;
  /**
   * Drop the connection without waiting for the closing handshake. Present on `ws` in Node, absent
   * in browsers — {@link TransportClient.close} uses it only as a fallback when the peer does not
   * complete the handshake.
   */
  terminate?(): void;
  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (ev: { data?: unknown; code?: number; reason?: string }) => void,
    options?: { once?: boolean },
  ): void;
  readonly readyState?: number;
  /** Browsers default to `"blob"`; asking for `"arraybuffer"` keeps binary frames synchronous.
   *  Absent on `ws` in Node, which always delivers a Buffer. */
  binaryType?: string;
}

export type SocketFactory = (url: string) => ClientSocket;

/** The same socket, seen through the signature real WebSockets actually have. See {@link ClientSocket.send}. */
export interface BinaryCapableSocket {
  send(data: Uint8Array): void;
}

const globalWebSocket = (globalThis as { WebSocket?: new (url: string) => unknown }).WebSocket;

/** Generous for a loopback daemon, short enough that a UI can report the failure. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

/** How long a graceful close may take before the connection is dropped outright. */
export const CLOSE_HANDSHAKE_GRACE_MS = 1_000;

/** `WebSocket.readyState` values, named rather than compared as bare numbers. */
const CONNECTING = 0;
const OPEN = 1;

export class TransportClient {
  private socket: ClientSocket | undefined;
  private readonly handlers = new Set<EventHandler>();
  private readonly binaryHandlers = new Set<BinaryHandler>();
  private readonly closeHandlers = new Set<CloseHandler>();
  private readonly socketFactory: SocketFactory;
  /** Set to true when connect() rejects due to an error event. */
  private connectErrored = false;
  /**
   * Guards {@link announceClose}: one notification per connection, and none once {@link close} has
   * been called. A socket produces both `error` and `close` for a single failure, and the browser
   * fires `close` for the handshake `close()` starts - a caller told about all three would treat a
   * connection it hung up on as one that died under it.
   */
  private closeAnnounced = false;
  /**
   * Set when the daemon refused this connection for protocol skew — either because it sent a
   * `daemon.protocol.mismatch` event, or because the close code was
   * {@link PROTOCOL_MISMATCH_CLOSE_CODE}. Either signal alone is enough, which is the point: a
   * refusal stays legible whether the client reads events or only watches the socket, and it is
   * never confused with a network failure (no dropped connection produces 4426).
   */
  private refusal: DaemonProtocolMismatchMsg | undefined;

  /**
   * Commands handed over before the socket finished opening.
   *
   * `WebSocket.send` throws `InvalidStateError` while the socket is CONNECTING, and a caller has no
   * reasonable way to know: `connect()` has been called, the transport looks alive, and the handshake
   * is a few milliseconds it cannot observe. That throw escaped a React mount effect and unmounted
   * the whole tree, so the app came up blank whenever a session panel attached during boot.
   *
   * Buffering rather than dropping, because the racing command is usually a `session.attach` — a
   * dropped one leaves a panel that never receives its transcript, which is a subtler failure than
   * the crash it replaced.
   */
  private pending: ClientCommandMsg[] = [];

  private readonly connectTimeoutMs: number;

  /**
   * The command that introduces this connection, sent **before anything else on it**.
   *
   * A `client.hello` sent by the caller after `connect()` resolves is not first on the wire: the
   * buffer above is flushed inside the `open` handler, and the caller's continuation is a microtask
   * behind it. So a command issued while the socket was still opening overtook the hello and reached
   * the daemon on a connection with no identity — which the shell authorizer refuses outright
   * (`no-identity`), permanently, for a click the user made a few milliseconds too early.
   *
   * Passing it here instead makes the identity part of *establishing* the connection rather than the
   * first thing sent over it, which is what the daemon has always assumed.
   */
  private readonly handshake: (() => ClientCommandMsg | undefined) | undefined;

  constructor(
    private readonly url: string,
    options: {
      socketFactory?: SocketFactory;
      connectTimeoutMs?: number;
      handshake?: () => ClientCommandMsg | undefined;
    } = {},
  ) {
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.handshake = options.handshake;
    this.socketFactory =
      options.socketFactory ??
      ((u) => {
        if (!globalWebSocket) throw new Error("global WebSocket is not available");
        return new globalWebSocket(u) as unknown as ClientSocket;
      });
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = this.socketFactory(this.url);
      this.socket = socket;
      this.closeAnnounced = false;
      // Browsers default to delivering binary messages as Blobs, which are async to read. Asking
      // for ArrayBuffer keeps binary-frame delivery in step with text frames. `ws` in Node ignores
      // this (it always yields a Buffer), and a test fake may not have the property at all.
      try { if ("binaryType" in socket) (socket as { binaryType?: string }).binaryType = "arraybuffer"; } catch { /* read-only on some fakes */ }
      // A refused connection fires `error` promptly, but a host that accepts the TCP connection and
      // never completes the upgrade — a firewall DROP, or something squatting the port that is not
      // a daemon — fires nothing at all, and this promise would never settle. Callers then hang
      // with no way to report why.
      const timer = setTimeout(() => {
        this.connectErrored = true;
        try { socket.close(); } catch { /* already gone */ }
        this.announceClose({ reason: `connection to ${this.url} timed out after ${this.connectTimeoutMs}ms` });
        reject(new Error(`connection to ${this.url} timed out after ${this.connectTimeoutMs}ms`));
      }, this.connectTimeoutMs);
      const settle = () => clearTimeout(timer);

      socket.addEventListener(
        "open",
        () => {
          settle();
          try {
            this.flushPending(socket);
          } catch (err) {
            /**
             * The first write on a socket that has just opened failed.
             *
             * `settle()` has already cancelled the connect deadline, so before this the throw left
             * `connect()` pending **forever** - no timeout, no rejection, and a caller (`connectLocal`,
             * and through it the boot path) waiting on a promise nothing could ever settle. The
             * handshake supplier added a second way to reach that state, but the queued sends below
             * it were always one; either way the connection is not usable and the dial has to say so.
             */
            this.connectErrored = true;
            this.pending = [];
            try { socket.close(); } catch { /* already gone */ }
            const reason = err instanceof Error ? err.message : String(err);
            this.announceClose({ reason: `the daemon connection failed on open: ${reason}` });
            reject(err instanceof Error ? err : new Error(reason));
            return;
          }
          resolve();
        },
        { once: true },
      );
      socket.addEventListener(
        "error",
        () => {
          settle();
          this.connectErrored = true;
          // Nothing will carry these now; holding them would replay a dead session's commands onto
          // whatever socket comes next.
          this.pending = [];
          // An `error` after the socket opened is a connection that has gone away mid-session, and
          // Node's `ws` does not always follow it with a `close`. Announcing from both paths (and
          // de-duplicating in `announceClose`) is what makes "the daemon died" reportable rather
          // than merely eventual.
          this.announceClose({ reason: "websocket connection error" });
          reject(new Error("websocket connection error"));
        },
        { once: true },
      );
      socket.addEventListener("close", (ev) => {
        if (ev.code === PROTOCOL_MISMATCH_CLOSE_CODE && this.refusal === undefined) {
          // The event may have been lost with the close; synthesise what we know so a caller
          // watching only `protocolMismatch` still gets a legible answer rather than silence.
          this.refusal = {
            type: "daemon.protocol.mismatch",
            daemonVersion: "unknown", clientVersion: "unknown",
            reason: ev.reason && ev.reason.length > 0 ? ev.reason : "daemon refused this protocol version",
            hint: PROTOCOL_MISMATCH_HINT,
          };
        }
        // Held commands cannot be carried by a socket that is gone, and the next socket is a
        // different connection: replaying them there would re-issue a dead session's work.
        this.pending = [];
        this.announceClose({
          ...(ev.code === undefined ? {} : { code: ev.code }),
          reason: this.refusal?.reason ?? (ev.reason && ev.reason.length > 0 ? ev.reason : "the daemon connection closed"),
        });
      });
      socket.addEventListener("message", (ev) => {
        if (typeof ev.data === "string") { this.onText(ev.data); return; }
        this.onBinaryData(ev.data);
      });
    });
  }

  /** Synchronous for every shape but `Blob`, so frame ordering within a socket is preserved. */
  private onBinaryData(data: unknown): void {
    const bytes = toBytes(data);
    if (bytes) { this.dispatchBytes(bytes); return; }
    // Browser `WebSocket` with the default `binaryType: "blob"`: readable only asynchronously.
    void toBytesAsync(data).then((async) => { if (async) this.dispatchBytes(async); });
  }

  private dispatchBytes(bytes: Uint8Array): void {
    const frame = decodeBinaryFrame(bytes);
    if (frame) {
      for (const handler of this.binaryHandlers) handler(frame);
      return;
    }
    // Not one of ours as a binary frame: `ws` in Node delivers text frames as Buffers too, so fall
    // back to the text decoder before dropping it.
    this.onText(new TextDecoder().decode(bytes));
  }

  private onText(raw: string): void {
    const event = decodeDaemonFrame(raw);
    if (!event) return;
    if (event.type === "daemon.protocol.mismatch") this.refusal = event;
    for (const handler of this.handlers) handler(event);
  }

  /** The refusal, if this connection was rejected for protocol skew. See {@link refusal}. */
  get protocolMismatch(): DaemonProtocolMismatchMsg | undefined {
    return this.refusal;
  }

  /**
   * Introduce the connection, then release everything held during the handshake — in that order.
   *
   * The order is the whole point; see {@link handshake}. Called from the `open` listener and
   * nowhere else, so this runs exactly once per socket, before `connect()` resolves.
   */
  private flushPending(socket: ClientSocket): void {
    const hello = this.handshake?.();
    if (hello !== undefined) socket.send(encodeFrame(hello));
    const queued = this.pending;
    this.pending = [];
    for (const command of queued) socket.send(encodeFrame(command));
  }

  send(command: ClientCommandMsg): void {
    const socket = this.socket;
    if (!socket) return;
    // `readyState` is optional on the structural socket type used by tests, where a fake is always
    // ready; a real WebSocket always reports it.
    const state = socket.readyState;
    if (state !== undefined && state !== OPEN) {
      // CONNECTING: hold it for the open handler. CLOSING/CLOSED: there is nothing to hold it for,
      // and queueing would leak commands for a connection that is never coming back.
      if (state === CONNECTING) this.pending.push(command);
      return;
    }
    socket.send(encodeFrame(command));
  }

  /**
   * Send a bulk payload as a raw binary frame. Unlike {@link send} it is **not** buffered while the
   * socket is connecting: a bulk payload is large, and holding megabytes for a socket that may
   * never open trades a dropped request for a memory leak. Returns false when nothing was sent.
   */
  sendBinary(header: BinaryFrameHeaderMsg, payload: Uint8Array): boolean {
    const socket = this.socket;
    if (!socket) return false;
    const state = socket.readyState;
    if (state !== undefined && state !== OPEN) return false;
    (socket as unknown as BinaryCapableSocket).send(encodeBinaryFrame(header, payload));
    return true;
  }

  onBinary(handler: BinaryHandler): () => void {
    this.binaryHandlers.add(handler);
    return () => {
      this.binaryHandlers.delete(handler);
    };
  }

  /** See {@link SessionTransport.onClose}. */
  onClose(handler: CloseHandler): () => void {
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  /**
   * Tell subscribers this connection is over - once, and never for a close we asked for.
   *
   * A handler that throws must not stop the others from hearing: this is the notification a caller
   * fails its in-flight work from, and a half-delivered one leaves half the app believing it is
   * still connected. Iterating a snapshot, because a handler is free to unsubscribe from inside it.
   */
  private announceClose(info: TransportCloseInfo): void {
    if (this.closeAnnounced) return;
    this.closeAnnounced = true;
    for (const handler of [...this.closeHandlers]) {
      try {
        handler(info);
      } catch { /* a subscriber's problem, not this connection's */ }
    }
  }

  transportInfo(): TransportInfo {
    return { mode: "direct" };
  }

  onEvent(handler: EventHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  close(): Promise<void> {
    // Before anything else: from here on a `close` event is the answer to this call, not news.
    this.closeAnnounced = true;
    return new Promise((resolve) => {
      const socket = this.socket;
      if (!socket) { resolve(); return; }
      // Short-circuit if already CLOSED (readyState === 3) or if connect() errored.
      // On Node 22 a refused connection fires error but the socket never transitions to
      // CLOSED — it stays CONNECTING (0) or CLOSING (2) and no close event ever fires.
      if (socket.readyState === 3 /* CLOSED */ || this.connectErrored) { resolve(); return; }

      // `close()` starts a handshake the peer has to finish. A peer that never replies — a stalled
      // process, or a test server torn down without draining — leaves the connection half-open: this
      // promise never settles and the peer keeps a socket it will never read. Give the handshake a
      // bounded window, then drop the connection outright where the runtime allows it, so the peer
      // sees a TCP close instead of an idle socket.
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try { socket.terminate?.(); } catch { /* already gone */ }
        finish();
      }, CLOSE_HANDSHAKE_GRACE_MS);
      socket.addEventListener("close", finish, { once: true });
      socket.close();
    });
  }
}
