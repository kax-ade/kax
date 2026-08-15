/**
 * The raw-WebSocket ingress (architecture §8.1, §8.3).
 *
 * Framing, connection lifecycle and delivery — the same three things `live.ts` owns for socket.io,
 * and nothing more. It shares `live-core.ts` with the socket.io ingress through the runtime it is
 * given, so there is one authorization implementation, one room namespace and one set of registry
 * addresses however a client arrived. See `live-hub.ts` for why that is not negotiable.
 *
 * The wire is `ws-envelope.ts`, described normatively in `docs/relay-ws-protocol.md`.
 *
 * ## What this ingress does *not* do yet
 *
 * **Cross-node fan-out.** socket.io's connections are reached on other relay nodes by
 * `@socket.io/redis-adapter`; these are not reached at all. On a single-node relay that is
 * invisible. On a multi-node one it means: a raw-path client is only delivered events emitted by
 * the node holding its connection, so a frame from a machine whose uplink landed on another node
 * never arrives; `resyncVisibility` and `disconnectPrincipal` (§4.3) only reach raw connections on
 * the node that ran them, so a membership revocation or an epoch bump can be applied late or not at
 * all for a raw connection elsewhere; and `fenceOtherUplinks` cannot see a duplicate raw uplink on
 * another node. Until a Redis-backed room adapter exists for this ingress, a deployment serving the
 * raw path must pin a client and the machines it talks to onto one node — or run one node.
 */
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { MAX_RELAY_SOCKET_MESSAGE_BYTES } from "@cadre/protocol";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { Principal } from "./auth.js";
import type { LiveConnectionHandlers } from "./live-core.js";
import { RoomRegistry, type LiveConnection, type LiveIngress } from "./live-hub.js";
import type { LiveRuntime } from "./live-runtime.js";
import {
  decodeEnvelope, decodeHello, encodeEnvelope,
  RELAY_WS_CLOSE, RELAY_WS_HANDSHAKE_TIMEOUT_MS, RELAY_WS_PATH,
} from "./ws-envelope.js";

/**
 * How much a peer may send before it has authenticated.
 *
 * A client is allowed to pipeline — send `hello` and its first `room` in the same tick — so
 * anything that arrives while `checkToken` and the visibility reads are in flight is queued and
 * replayed once the connection is established. Queued, therefore bounded: 64 KiB is orders of
 * magnitude more than a handshake plus a few `room` requests, and it is what stops the queue being
 * a way to make an unauthenticated socket hold `maxPayload` worth of memory per message. Over
 * budget is a protocol close, not a silent drop, because a client that hits this is malfunctioning.
 */
export const MAX_PENDING_HANDSHAKE_BYTES = 64 * 1024;

/**
 * ...and how many, because a byte budget alone is not a bound.
 *
 * An empty text frame costs zero bytes and one array entry, so a peer could queue an unbounded
 * number of them without the byte budget ever noticing. The handshake timeout caps the *duration*
 * of that, not the memory. Sixteen is well past any real pipeline — a hello plus the `room`
 * requests a client opens with — and the two limits together make the queue actually finite.
 */
export const MAX_PENDING_HANDSHAKE_MESSAGES = 16;

export type RawWebSocketIngressOptions = {
  /** The HTTP server whose `upgrade` events are inspected. Usually the one socket.io is also on. */
  server: HttpServer;
  /** Defaults to {@link RELAY_WS_PATH}. Must differ from socket.io's path. */
  path?: string;
  handshakeTimeoutMs?: number;
  /** Defaults to {@link MAX_RELAY_SOCKET_MESSAGE_BYTES}. See the note on the ceiling below. */
  maxPayload?: number;
  onError?: (err: Error) => void;
};

export type RawWebSocketIngress = {
  /** The path upgrades are accepted on. */
  readonly path: string;
  /** How many connections this ingress currently holds, authenticated or not. */
  readonly size: number;
  close(): Promise<void>;
};

class RawConnection implements LiveConnection {
  readonly rooms = new Set<string>();
  principal: Principal | undefined;

  constructor(
    readonly id: string,
    private readonly socket: WebSocket,
    private readonly registry: RoomRegistry,
    private readonly onError: ((err: Error) => void) | undefined,
  ) {}

  get connected(): boolean {
    return this.socket.readyState === this.socket.OPEN;
  }

  join(room: string): void {
    if (this.rooms.has(room)) return;
    this.rooms.add(room);
    this.registry.join(this, room);
  }

  leave(room: string): void {
    if (!this.rooms.delete(room)) return;
    this.registry.leave(this, room);
  }

  send(event: string, payload: unknown): void {
    this.sendRaw(encodeEnvelope({ type: event, data: payload }));
  }

  /** Used by the ingress's fan-out, which serializes one payload for the whole room. */
  sendRaw(text: string): void {
    if (this.socket.readyState !== this.socket.OPEN) return;
    try {
      this.socket.send(text);
    } catch (err) {
      this.onError?.(err as Error);
    }
  }

  close(code?: number, reason?: string): void {
    try {
      this.socket.close(code, reason);
    } catch (err) {
      this.onError?.(err as Error);
    }
  }
}

/**
 * Serve the raw-WebSocket ingress for an existing {@link LiveRuntime}.
 *
 * ## The size ceiling
 *
 * `ws`'s `maxPayload` is set to {@link MAX_RELAY_SOCKET_MESSAGE_BYTES} — the same number
 * `RELAY_SOCKET_OPTIONS` gives socket.io's `maxHttpBufferSize`, so the fleet-wide exposure that
 * number exists to bound (`sockets × 1 MiB`) is identical on both paths rather than doubled by the
 * second ingress. `ws` compares the running total of the *declared* fragment lengths against it
 * before buffering each fragment's bytes (`receiver.js`, `haveLength`), and closes with 1009 when
 * it is exceeded; nothing here has to re-check.
 *
 * A sender's budget is unchanged too. `MAX_RELAY_FRAME_BYTES` subtracts
 * `SOCKET_IO_ENVELOPE_BYTES` (64) from the ceiling to cover socket.io's own framing; this envelope
 * adds 24 bytes to a `frame`, well inside that reserve, so a client that sizes a frame for one
 * ingress fits on the other. `ws-envelope.test.ts` measures it rather than trusting this paragraph.
 *
 * ## Sharing an HTTP server with socket.io
 *
 * Both attach an `upgrade` listener; Node calls both. This one handles exactly its own path and
 * returns otherwise, and engine.io does the same for `/socket.io/` — its fallback for an unhandled
 * upgrade only destroys the socket after a second, and then only if nothing has been written to it,
 * which a completed WebSocket handshake always has. Attach order therefore does not matter.
 */
export const attachRawWebSocketIngress = (
  runtime: LiveRuntime,
  options: RawWebSocketIngressOptions,
): RawWebSocketIngress => {
  const path = options.path ?? RELAY_WS_PATH;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? RELAY_WS_HANDSHAKE_TIMEOUT_MS;
  const registry = new RoomRegistry();
  const connections = new Set<RawConnection>();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: options.maxPayload ?? MAX_RELAY_SOCKET_MESSAGE_BYTES,
  });
  let nextId = 0;

  const ingress: LiveIngress = {
    emit: (rooms, event, payload) => {
      if (rooms.length === 0) return;
      const targets = registry.union(rooms);
      if (targets.length === 0) return;
      let text: string;
      try {
        // Serialized once for the whole room, not once per connection.
        text = encodeEnvelope({ type: event, data: payload });
      } catch (err) {
        // `JSON.stringify` throws on a cycle or a BigInt. Caught here rather than left to escape,
        // because the hub calls each ingress in turn: a throw would abort the fan-out mid-way, and
        // which wires had already been served would depend on registration order. Reported through
        // `onError` rather than swallowed — a payload the relay cannot serialize is a bug upstream.
        options.onError?.(err as Error);
        return;
      }
      for (const target of targets) (target as RawConnection).sendRaw(text);
    },
    // Local only. See the cross-node caveat in this file's header.
    connectionsIn: (room) => Promise.resolve([...registry.members(room)]),
  };
  const unregister = runtime.hub.register(ingress);

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const url = request.url;
    if (url === undefined) return;
    // `URL` rather than a prefix compare: `/relay/v1?token=…` must not match a *different* path,
    // and a query string must not become part of the comparison.
    let pathname: string;
    try {
      pathname = new URL(url, "http://relay.invalid").pathname;
    } catch {
      return;
    }
    // Someone else's upgrade. Returning — rather than destroying the socket — is required, not
    // lazy: Node calls *every* `upgrade` listener, so socket.io's is about to run on this same
    // socket and destroying it here would break `/socket.io/`. Cleanup for an upgrade *nobody*
    // claims is engine.io's: its listener ends the socket after a second when nothing has been
    // written to it. That is only true because socket.io is always attached alongside this
    // ingress; an ingress served alone would need to own that cleanup itself.
    if (pathname !== path) return;
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
  };
  options.server.on("upgrade", onUpgrade);

  wss.on("connection", (socket: WebSocket) => {
    const connection = new RawConnection(`raw-${++nextId}`, socket, registry, options.onError);
    connections.add(connection);
    registry.add(connection);

    let handlers: LiveConnectionHandlers | undefined;
    /** Set the instant a `hello` is accepted for processing, so a second one cannot race it. */
    let helloSeen = false;
    let closing = false;
    /** Messages that arrived while the handshake was in flight, replayed in order after it. */
    const pending: string[] = [];
    let pendingBytes = 0;

    const timer = setTimeout(() => {
      if (handlers === undefined) refuse(RELAY_WS_CLOSE.HANDSHAKE_TIMEOUT, "handshake timeout");
    }, handshakeTimeoutMs);

    function refuse(code: number, reason: string): void {
      if (closing) return;
      closing = true;
      clearTimeout(timer);
      connection.close(code, reason);
    }

    const dispatch = (raw: string): void => {
      const envelope = decodeEnvelope(raw);
      // Not a close: socket.io drops a malformed payload through `safeParse` and leaves the socket
      // alone, and an unknown `type` is how an additive protocol stays compatible (§2.2).
      if (envelope === null || handlers === undefined) return;
      // A request that carried no correlation id gets no ack, matching socket.io, where the ack
      // callback is optional and a client that passes none never learns the verdict.
      const ack = (ok: boolean): void => {
        if (envelope.id === undefined) return;
        connection.sendRaw(encodeEnvelope({ type: "ack", id: envelope.id, data: { ok } }));
      };
      switch (envelope.type) {
        case "room": {
          const onRoom = handlers.onRoom;
          if (!onRoom) {
            // A machine principal. socket.io registers no `room` listener on an uplink socket, so
            // there its ack callback is simply never invoked; a correlation id cannot be left
            // dangling the same way without leaking client state, so this path answers the denial
            // socket.io only ever implied. The verdict is the same: not allowed.
            ack(false);
            return;
          }
          void onRoom(envelope.data).then((result) => ack(result.ok));
          return;
        }
        case "frame":
          handlers.onFrame(envelope.data);
          return;
        case "signal":
          handlers.onSignal(envelope.data);
          return;
        case "uplink":
          handlers.onUplink?.(envelope.data);
          return;
        default:
          return; // includes a repeated `hello`: identity is fixed at the handshake
      }
    };

    const onHello = (raw: string): void => {
      const envelope = decodeEnvelope(raw);
      if (envelope === null || envelope.type !== "hello") {
        refuse(RELAY_WS_CLOSE.PROTOCOL, "expected hello");
        return;
      }
      helloSeen = true;
      const hello = decodeHello(envelope.data);
      const authenticating = hello === null
        ? Promise.resolve(null)
        : runtime.core.authenticate(hello.token);
      void authenticating.then((handshake) => {
        if (closing) return;
        if (handshake === null) {
          refuse(RELAY_WS_CLOSE.UNAUTHORIZED, "unauthorized");
          return;
        }
        if (!connection.connected) return; // gone while we were checking; nothing to attach
        clearTimeout(timer);
        connection.principal = handshake.principal;
        handlers = runtime.core.connect(connection, handshake);
        // `ready` echoes the hello's correlation id when it had one, so a client can await its
        // handshake exactly as it awaits a `room` ack.
        connection.sendRaw(encodeEnvelope({
          type: "ready",
          id: envelope.id,
          data: { principal: { kind: handshake.principal.kind, id: handshake.principal.id } },
        }));
        for (const queued of pending) dispatch(queued);
        pending.length = 0;
        pendingBytes = 0;
      }).catch(() => refuse(RELAY_WS_CLOSE.UNAUTHORIZED, "unauthorized"));
    };

    socket.on("message", (data: RawData, isBinary: boolean) => {
      if (closing) return;
      if (isBinary) {
        // Never valid: everything on this seam is sealed base64 inside a JSON payload. Refused
        // rather than dropped so an implementer finds out immediately.
        refuse(RELAY_WS_CLOSE.PROTOCOL, "binary frames are not supported");
        return;
      }
      const text = String(data);
      if (!helloSeen) {
        onHello(text);
        return;
      }
      if (handlers === undefined) {
        // `byteLength`, not `.length`: the latter counts UTF-16 code units, so a payload of
        // multi-byte characters would be measured at up to a third of what it actually holds.
        pendingBytes += Buffer.byteLength(text, "utf8");
        if (pendingBytes > MAX_PENDING_HANDSHAKE_BYTES || pending.length >= MAX_PENDING_HANDSHAKE_MESSAGES) {
          refuse(RELAY_WS_CLOSE.PROTOCOL, "too much data before the handshake completed");
          return;
        }
        pending.push(text);
        return;
      }
      dispatch(text);
    });

    socket.on("close", () => {
      clearTimeout(timer);
      connections.delete(connection);
      registry.remove(connection);
      handlers?.onDisconnect();
    });

    socket.on("error", (err) => options.onError?.(err));
  });

  return {
    path,
    get size(): number {
      return connections.size;
    },
    close: () =>
      new Promise<void>((resolve) => {
        options.server.removeListener("upgrade", onUpgrade);
        // Before the sockets, so nothing addressed during the teardown reaches a half-closed
        // ingress — and so a hub that outlives this ingress does not keep a dead one forever.
        unregister();
        for (const connection of connections) connection.close();
        wss.close(() => resolve());
      }),
  };
};
