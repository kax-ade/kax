/**
 * A relay stub speaking the raw-WebSocket protocol (`docs/relay-ws-protocol.md`), for tests that
 * need a real socket rather than an injected fake.
 *
 * It exists because the tests that prove `RelayTransportClient` correct used to drive a real
 * socket.io server, and a client migrated to another wire that is still tested against the old one
 * proves nothing. The surface is deliberately the *shape* socket.io's server had — `on("connection")`
 * yielding a per-connection object with `on(event)` / `emit(event, payload)` — so the assertions in
 * those tests continue to say what they said, while the bytes underneath are the ones the Go relay
 * speaks.
 *
 * It is a stub, not a relay: it authorizes nothing, keeps no rooms and answers every `room` request
 * with whatever the test's handler returns. What it *does* implement faithfully is the framing —
 * the handshake, the correlation ids of §5, the close codes of §3 and the ceiling of §6 — because
 * that is the part under test.
 *
 * Not exported from the package entry points; `tsup.config.ts` builds neither this file nor the
 * directory it lives in.
 */
import type { Server as HttpServer } from "node:http";
import { WebSocketServer, type RawData, type WebSocket } from "ws";

export const RELAY_WS_PATH = "/relay/v1";

/** §6: 1 MiB, the number both relay implementations enforce and answer 1009 for. */
export const MAX_MESSAGE_BYTES = 1024 * 1024;

type Envelope = { type: string; id?: string; data?: unknown };

export type FakeRelayConnection = {
  /** The token the peer presented in its `hello`. */
  readonly token: string;
  readonly connected: boolean;
  /** Subscribe to one inbound envelope type (`room`, `frame`, `signal`, `uplink`). */
  on(event: "room", handler: (data: unknown, ack: (result: { ok: boolean }) => void) => void): void;
  on(event: string, handler: (data: unknown) => void): void;
  /** Push one relay→client event: `{"type":event,"data":payload}` with no correlation id (§4.3). */
  emit(event: string, payload?: unknown): void;
  /** Bypass the codec, for the malformed input the codec cannot express. */
  sendRaw(text: string): void;
  /** Sever the transport with no close frame — a network failure, not an eviction. */
  drop(): void;
  /** A coded close, as the relay sends for a refusal (§3) or a terminal event (§4.3). */
  close(code?: number, reason?: string): void;
};

export type FakeRelay = {
  readonly connections: FakeRelayConnection[];
  on(event: "connection", handler: (connection: FakeRelayConnection) => void): void;
  removeAllListeners(event: "connection"): void;
  close(): Promise<void>;
};

/**
 * Serve the stub on an existing HTTP server, on {@link RELAY_WS_PATH}.
 *
 * `noServer` plus an `upgrade` listener rather than `new WebSocketServer({ server })`, for the
 * reason `live-ws.ts` gives: Node calls every `upgrade` listener, so a handler that claimed
 * everything would break any other ingress on the same server.
 */
export const attachFakeRelay = (server: HttpServer, options: { maxPayload?: number } = {}): FakeRelay => {
  const wss = new WebSocketServer({ noServer: true, maxPayload: options.maxPayload ?? MAX_MESSAGE_BYTES });
  const connections: FakeRelayConnection[] = [];
  let onConnection: ((connection: FakeRelayConnection) => void) | undefined;

  const onUpgrade = (request: { url?: string }, socket: never, head: never): void => {
    let pathname: string;
    try {
      pathname = new URL(request.url ?? "", "http://relay.invalid").pathname;
    } catch {
      return;
    }
    if (pathname !== RELAY_WS_PATH) return;
    wss.handleUpgrade(request as never, socket, head, (ws) => wss.emit("connection", ws, request));
  };
  server.on("upgrade", onUpgrade as never);

  wss.on("connection", (ws: WebSocket) => {
    const handlers = new Map<string, ((data: unknown, ack: (result: { ok: boolean }) => void) => void)[]>();
    let token = "";
    let live = false;

    const send = (envelope: Envelope): void => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(JSON.stringify({ type: envelope.type, id: envelope.id, data: envelope.data }));
    };

    const connection: FakeRelayConnection = {
      get token() { return token; },
      get connected() { return ws.readyState === ws.OPEN; },
      on(event: string, handler: (data: unknown, ack: (result: { ok: boolean }) => void) => void): void {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      emit(event: string, payload?: unknown): void {
        send({ type: event, data: payload });
      },
      sendRaw(text: string): void {
        if (ws.readyState === ws.OPEN) ws.send(text);
      },
      drop(): void {
        // `terminate`, not `close`: no close frame reaches the peer, which is what a vanished
        // network looks like and what the client's reconnect path has to survive.
        ws.terminate();
      },
      close(code = 1000, reason = ""): void {
        ws.close(code, reason);
      },
    };
    connections.push(connection);

    // `ws` answers an over-limit message with close 1009 and *also* emits `error`; without a
    // listener that error is thrown into the process, which is a test-harness failure rather than
    // the ceiling working.
    ws.on("error", () => undefined);

    ws.on("message", (raw: RawData, isBinary: boolean) => {
      if (isBinary) {
        ws.close(4400, "binary frames are not supported");
        return;
      }
      let envelope: Envelope | null;
      try {
        const parsed: unknown = JSON.parse(String(raw));
        envelope = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          && typeof (parsed as Envelope).type === "string" && (parsed as Envelope).type !== ""
          ? (parsed as Envelope)
          : null;
      } catch {
        envelope = null;
      }
      if (envelope === null) return; // §2: ignored, never fatal

      if (!live) {
        if (envelope.type !== "hello") {
          ws.close(4400, "expected hello");
          return;
        }
        const supplied = (envelope.data as { token?: unknown } | undefined)?.token;
        if (typeof supplied !== "string" || supplied === "") {
          ws.close(4401, "unauthorized");
          return;
        }
        token = supplied;
        live = true;
        send({ type: "ready", id: envelope.id, data: { principal: { kind: "user", id: "u-1" } } });
        onConnection?.(connection);
        return;
      }

      const list = handlers.get(envelope.type);
      if (!list) return; // §2: an unknown type is ignored, never refused
      // §5: a request with a correlation id is answered; one without is processed in silence.
      const ack = (result: { ok: boolean }): void => {
        if (envelope.id === undefined) return;
        send({ type: "ack", id: envelope.id, data: result });
      };
      for (const handler of list) handler(envelope.data, ack);
    });
  });

  return {
    connections,
    on(_event: "connection", handler: (connection: FakeRelayConnection) => void): void {
      onConnection = handler;
    },
    removeAllListeners(): void {
      onConnection = undefined;
    },
    close(): Promise<void> {
      server.removeListener("upgrade", onUpgrade as never);
      for (const client of wss.clients) client.terminate();
      return new Promise((resolve) => wss.close(() => resolve()));
    },
  };
};
