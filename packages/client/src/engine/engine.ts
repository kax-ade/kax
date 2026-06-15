import { TransportClient, type SessionTransport, type SocketFactory, type TransportInfo } from "@cadre/transport/client";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

export type EngineStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface Engine {
  connect(url: string): Promise<void>;
  connectWith(transport: SessionTransport): Promise<void>;
  disconnect(): Promise<void>;
  send(command: ClientCommandMsg): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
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

  async function connectWith(transport: SessionTransport): Promise<void> {
    state = "connecting";
    client = transport;
    client.onEvent((event) => {
      for (const h of handlers) h(event);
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
