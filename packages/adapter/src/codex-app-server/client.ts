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
    for (const { reject } of this.pending.values()) reject(new Error("transport closed"));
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
