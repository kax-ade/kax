import { decodeDaemonFrame, encodeFrame } from "./frame.js";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { TransportInfo } from "./session-transport.js";

type EventHandler = (event: DaemonEventMsg) => void;

/** Structural subset of the WebSocket API the client uses (keeps us off the global WebSocket type). */
export interface ClientSocket {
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
    listener: (ev: { data?: unknown }) => void,
    options?: { once?: boolean },
  ): void;
  readonly readyState?: number;
}

export type SocketFactory = (url: string) => ClientSocket;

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
  private readonly socketFactory: SocketFactory;
  /** Set to true when connect() rejects due to an error event. */
  private connectErrored = false;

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

  constructor(
    private readonly url: string,
    options: { socketFactory?: SocketFactory; connectTimeoutMs?: number } = {},
  ) {
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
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
      // A refused connection fires `error` promptly, but a host that accepts the TCP connection and
      // never completes the upgrade — a firewall DROP, or something squatting the port that is not
      // a daemon — fires nothing at all, and this promise would never settle. Callers then hang
      // with no way to report why.
      const timer = setTimeout(() => {
        this.connectErrored = true;
        try { socket.close(); } catch { /* already gone */ }
        reject(new Error(`connection to ${this.url} timed out after ${this.connectTimeoutMs}ms`));
      }, this.connectTimeoutMs);
      const settle = () => clearTimeout(timer);

      socket.addEventListener(
        "open",
        () => {
          settle();
          this.flushPending(socket);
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
          reject(new Error("websocket connection error"));
        },
        { once: true },
      );
      socket.addEventListener("message", (ev) => {
        const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
        const event = decodeDaemonFrame(raw);
        if (event) for (const handler of this.handlers) handler(event);
      });
    });
  }

  private flushPending(socket: ClientSocket): void {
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
