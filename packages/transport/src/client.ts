import { decodeDaemonFrame, encodeFrame } from "./frame.js";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { TransportInfo } from "./session-transport.js";

type EventHandler = (event: DaemonEventMsg) => void;

/** Structural subset of the WebSocket API the client uses (keeps us off the global WebSocket type). */
export interface ClientSocket {
  send(data: string): void;
  close(): void;
  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (ev: { data?: unknown }) => void,
    options?: { once?: boolean },
  ): void;
  readonly readyState?: number;
}

export type SocketFactory = (url: string) => ClientSocket;

const globalWebSocket = (globalThis as { WebSocket?: new (url: string) => unknown }).WebSocket;

export class TransportClient {
  private socket: ClientSocket | undefined;
  private readonly handlers = new Set<EventHandler>();
  private readonly socketFactory: SocketFactory;
  /** Set to true when connect() rejects due to an error event. */
  private connectErrored = false;

  constructor(private readonly url: string, options: { socketFactory?: SocketFactory } = {}) {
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
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener(
        "error",
        () => {
          this.connectErrored = true;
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

  send(command: ClientCommandMsg): void {
    this.socket?.send(encodeFrame(command));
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
      socket.addEventListener("close", () => resolve(), { once: true });
      socket.close();
    });
  }
}
