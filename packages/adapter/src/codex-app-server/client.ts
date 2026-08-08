import {
  isNotification,
  isRequest,
  isResponse,
  type JsonRpcId,
  type JsonRpcMessage,
} from "./protocol.js";

export interface Transport {
  send(message: JsonRpcMessage): void;
  messages: AsyncIterable<JsonRpcMessage>;
  close?(): void;
  /**
   * Why the transport ended, when it ended for a reason worth reporting — a child that never
   * started, say. Pending requests reject with this instead of the generic "transport closed",
   * which is the only way a spawn failure reaches the caller of `start()` intact.
   */
  failure?(): Error | undefined;
}

export interface ClientHandlers {
  onNotification?: (message: JsonRpcMessage) => void;
  onServerRequest?: (message: JsonRpcMessage) => void;
}

export class JsonRpcClient {
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private handlers: ClientHandlers;

  constructor(
    private readonly transport: Transport,
    handlers: ClientHandlers = {},
  ) {
    this.handlers = handlers;
  }

  setHandlers(handlers: ClientHandlers): void {
    this.handlers = handlers;
  }

  close(): void {
    this.transport.close?.();
  }

  start(): void {
    void this.pump();
  }

  private async pump(): Promise<void> {
    for await (const message of this.transport.messages) {
      if (isResponse(message)) {
        const entry = this.pending.get(message.id);
        if (!entry) continue;
        this.pending.delete(message.id);
        if (message.error) entry.reject(new Error(message.error.message));
        else entry.resolve(message.result);
      } else if (isRequest(message)) {
        this.handlers.onServerRequest?.(message);
      } else if (isNotification(message)) {
        this.handlers.onNotification?.(message);
      }
    }
    const reason = this.transport.failure?.() ?? new Error("transport closed");
    for (const { reject } of this.pending.values()) reject(reason);
    this.pending.clear();
  }

  request(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.transport.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.transport.send({ jsonrpc: "2.0", method, params });
  }

  respond(id: JsonRpcId, result: unknown): void {
    this.transport.send({ jsonrpc: "2.0", id, result });
  }
}
