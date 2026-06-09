import { randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import { decodeClientFrame, encodeFrame } from "./frame.js";
import type { SessionHost, ReplyContext } from "./host.js";
import type { DaemonEventMsg } from "@cadre/protocol";

export interface TransportServerOptions {
  port?: number;
  onError?: (err: Error) => void;
}

export class TransportServer {
  private wss: WebSocketServer | undefined;
  private boundPort = 0;

  constructor(
    private readonly host: SessionHost,
    private readonly options: TransportServerOptions = {},
  ) {}

  get port(): number {
    return this.boundPort;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({ host: "127.0.0.1", port: this.options.port ?? 0 });
      this.wss = wss;
      wss.on("connection", (socket) => this.onConnection(socket));
      wss.on("error", (err) => this.options.onError?.(err));
      wss.once("error", reject);
      wss.once("listening", () => {
        const address = wss.address();
        if (address && typeof address === "object") this.boundPort = address.port;
        resolve();
      });
    });
  }

  private onConnection(socket: WebSocket): void {
    const connectionId = randomUUID();
    const sendToSocket = (event: DaemonEventMsg) => {
      try {
        socket.send(encodeFrame(event));
      } catch (err) {
        this.options.onError?.(err as Error);
      }
    };
    const unsubscribe = this.host.onEvent(sendToSocket);
    const ctx: ReplyContext = { connectionId, reply: sendToSocket };
    socket.on("message", (data: { toString(): string }) => {
      const command = decodeClientFrame(data.toString());
      if (!command) return;
      if (command.type === "client.hello") {
        // Transport owns socket->identity; the daemon reads it off ctx.
        ctx.identity = { userId: command.userId, name: command.name };
        return;
      }
      this.host.handle(command, ctx);
    });
    socket.on("close", () => {
      unsubscribe();
      this.host.onDisconnect?.(connectionId);
    });
    socket.on("error", (err) => this.options.onError?.(err));
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      const wss = this.wss;
      if (!wss) {
        resolve();
        return;
      }
      for (const client of wss.clients) client.close();
      wss.close(() => resolve());
    });
  }
}
