import { randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import { decodeClientFrame, encodeFrame } from "./frame.js";
import type { SessionHost, ReplyContext } from "./host.js";
import type { DaemonEventMsg } from "@cadre/protocol";

export interface TransportServerOptions {
  port?: number;
  onError?: (err: Error) => void;
  /**
   * When set, a connection must present this exact token in `client.hello` before any command
   * other than `daemon.info` is dispatched, and is closed if it has not done so within
   * {@link AUTH_DEADLINE_MS}.
   *
   * This is a *capability* protected by file permissions — the token lives in `daemon.lock`
   * alongside the daemon's other local state — not a boundary against an attacker already running
   * as this user, who can simply read that file. What it does remove is the class of caller that
   * can reach a loopback port but cannot read local files, notably a web page in a browser, and
   * another user on a shared machine. Relay-mode clients never see the lock file and have their
   * identity stamped by the relay, which is why the requirement is opt-in and lives here rather
   * than in the protocol.
   */
  requireToken?: string;
}

/** How long a connection may stay unauthenticated before the server drops it. */
export const AUTH_DEADLINE_MS = 2_000;

/** Answerable before authentication: it is the adoption handshake, and publishes only ids,
 *  versions and paths. Everything else waits for the token. */
const PRE_AUTH_COMMANDS = new Set(["daemon.info"]);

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
    const required = this.options.requireToken;
    let authenticated = required === undefined;
    const authTimer = authenticated
      ? undefined
      : setTimeout(() => { if (!authenticated) socket.close(); }, AUTH_DEADLINE_MS);

    socket.on("message", (data: { toString(): string }) => {
      const command = decodeClientFrame(data.toString());
      if (!command) return;
      if (command.type === "client.hello") {
        if (required !== undefined && command.token !== required) {
          // Say nothing about why: a caller guessing tokens learns only that it was dropped.
          socket.close();
          return;
        }
        authenticated = true;
        if (authTimer) clearTimeout(authTimer);
        // Transport owns socket->identity; the daemon reads it off ctx.
        ctx.identity = { userId: command.userId, name: command.name };
        return;
      }
      if (!authenticated && !PRE_AUTH_COMMANDS.has(command.type)) return;
      this.host.handle(command, ctx);
    });
    socket.on("close", () => {
      if (authTimer) clearTimeout(authTimer);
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
