import { TransportClient, type SocketFactory } from "@cadre/transport/client";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

export type EngineStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface Engine {
  connect(url: string): Promise<void>;
  disconnect(): Promise<void>;
  send(command: ClientCommandMsg): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
  status(): EngineStatus;
}

export interface EngineOptions {
  socketFactory?: SocketFactory;
}

export function createEngine(options: EngineOptions = {}): Engine {
  let client: TransportClient | undefined;
  let state: EngineStatus = "disconnected";
  const handlers = new Set<(event: DaemonEventMsg) => void>();

  return {
    async connect(url) {
      state = "connecting";
      client = new TransportClient(url, options.socketFactory ? { socketFactory: options.socketFactory } : {});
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
  };
}
