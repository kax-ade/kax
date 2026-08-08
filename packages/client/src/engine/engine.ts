import { TransportClient, type SessionTransport, type SocketFactory, type TransportInfo } from "@cadre/transport/client";
import type { BinaryFrameHeaderMsg, ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

export type EngineStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

/** A bulk payload, as every transport reports it. */
export interface EngineBinaryFrame {
  header: BinaryFrameHeaderMsg;
  payload: Uint8Array;
}

export interface Engine {
  connect(url: string): Promise<void>;
  connectWith(transport: SessionTransport): Promise<void>;
  disconnect(): Promise<void>;
  send(command: ClientCommandMsg): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
  /**
   * Send a bulk payload as a binary frame. Returns false when the current transport has no binary
   * path of its own - the caller then falls back to the `binary.frame` text command, which is how
   * the relay carries bytes anyway.
   */
  sendBinary(header: BinaryFrameHeaderMsg, payload: Uint8Array): boolean;
  /**
   * Subscribe to inbound bulk payloads. Present unconditionally, but **inert on a transport that
   * cannot deliver them** - see {@link Engine.canReceiveBinary}, which callers must check before
   * asking for content they would otherwise wait for forever.
   */
  onBinary(handler: (frame: EngineBinaryFrame) => void): () => void;
  /**
   * Whether inbound binary frames can arrive at all on the current transport.
   *
   * False for `MultiMachineTransport` (the relay fan-out): it forwards a `binary.frame` *out* on
   * the header's machine id, but its per-machine `RelayTransportClient` delivers inbound frames to
   * `onBinary`, which the pool does not subscribe to. Until that is closed in `@cadre/transport`,
   * a read over fan-out has to fail fast rather than hang.
   */
  canReceiveBinary(): boolean;
  status(): EngineStatus;
  transportInfo(): TransportInfo | undefined;
}

export interface EngineOptions {
  socketFactory?: SocketFactory;
}

export function createEngine(options: EngineOptions = {}): Engine {
  let client: SessionTransport | undefined;
  let state: EngineStatus = "disconnected";
  const handlers = new Set<(event: DaemonEventMsg) => void>();
  // Held across reconnects: the filesystem client subscribes once, at boot, and must survive a
  // transport swap (local -> relay) without re-registering.
  const binaryHandlers = new Set<(frame: EngineBinaryFrame) => void>();

  async function connectWith(transport: SessionTransport): Promise<void> {
    state = "connecting";
    client = transport;
    client.onEvent((event) => {
      for (const h of handlers) h(event);
    });
    client.onBinary?.((frame) => {
      for (const h of binaryHandlers) h(frame);
    });
    try {
      await client.connect();
      state = "connected";
    } catch (err) {
      state = "disconnected";
      throw err;
    }
  }

  return {
    connectWith,
    async connect(url) {
      await connectWith(new TransportClient(url, options.socketFactory ? { socketFactory: options.socketFactory } : {}));
    },
    async disconnect() {
      try {
        await client?.close();
      } finally {
        client = undefined;
        state = "disconnected";
      }
    },
    send(command) {
      client?.send(command);
    },
    sendBinary(header, payload) {
      return client?.sendBinary?.(header, payload) ?? false;
    },
    onBinary(handler) {
      binaryHandlers.add(handler);
      return () => binaryHandlers.delete(handler);
    },
    canReceiveBinary() {
      return typeof client?.onBinary === "function";
    },
    onEvent(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    status() {
      return state;
    },
    transportInfo() {
      return client?.transportInfo?.();
    },
  };
}
