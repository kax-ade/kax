/**
 * The socket.io ingress.
 *
 * Framing, connection lifecycle and delivery — nothing else. Every authorization decision, room
 * membership rule, registry address and presence transition lives in `live-core.ts`, which knows
 * nothing about socket.io; see `live-hub.ts` for why the seam exists and how it is enforced.
 *
 * This file is what a Go relay eventually deletes. `live-core.ts` is what it reimplements.
 */
import { MAX_RELAY_SOCKET_MESSAGE_BYTES } from "@cadre/protocol";
import { type RemoteSocket, type Server, type ServerOptions, type Socket } from "socket.io";
import type { Principal } from "./auth.js";
import { disconnectPrincipalIn, type LiveDeps } from "./live-core.js";
import { CompositeHub, type LiveConnection, type LiveIngress } from "./live-hub.js";
import { createLiveRuntime, type LiveRuntime } from "./live-runtime.js";
import type { Visibility } from "./registry-rooms.js";

export type { LiveDeps } from "./live-core.js";

/**
 * The options every relay socket.io server is constructed with (§7.13).
 *
 * One object rather than an option list at the construction site, because the construction site is
 * not the only one that matters: `server.ts` builds the production server, and each socket test
 * builds its own. A ceiling written only in `server.ts` is a ceiling no test exercises, which is
 * exactly how `maxHttpBufferSize` came to be unset here in the first place — nothing failed when
 * nobody chose it.
 *
 * See {@link MAX_RELAY_SOCKET_MESSAGE_BYTES} for why the ceiling is the number it is. The raw
 * WebSocket ingress applies the same number through `ws`'s `maxPayload`; see `live-ws.ts`.
 */
export const RELAY_SOCKET_OPTIONS: Partial<ServerOptions> = {
  transports: ["websocket", "polling"],
  maxHttpBufferSize: MAX_RELAY_SOCKET_MESSAGE_BYTES,
};

type AnySocket = Socket | RemoteSocket<Record<string, unknown>, unknown>;

/**
 * Wrap a socket.io socket as a {@link LiveConnection}.
 *
 * `connected` is hard-coded true for a `RemoteSocket`, which has no such property: a remote socket
 * is only ever produced by `fetchSockets()`, i.e. it was in the room at the moment of the query, and
 * the one place the core reads `connected` is on the connection it is *handling* — always local.
 */
const asConnection = (socket: AnySocket): LiveConnection => ({
  id: socket.id,
  get principal(): Principal | undefined {
    return (socket.data as { principal?: Principal } | undefined)?.principal;
  },
  get rooms(): ReadonlySet<string> {
    return socket.rooms;
  },
  get connected(): boolean {
    return "connected" in socket ? socket.connected : true;
  },
  join: (room) => socket.join(room),
  leave: (room) => socket.leave(room),
  // socket.io types `emit` against a declared event map; this relay declares none, so the
  // parameter types collapse to `never`. The cast says "any event name, one argument", which is
  // exactly the shape every emit on this seam has had since `live.ts` was written.
  send: (event, payload) => {
    (socket.emit as (event: string, payload: unknown) => void)(event, payload);
  },
  close: () => socket.disconnect(true),
});

/** socket.io's half of the hub: its own rooms, plus whatever the Redis adapter reaches. */
const socketIoIngress = (io: Server): LiveIngress => ({
  emit: (rooms, event, payload) => {
    // Never `io.to([])`: an empty address must reach nobody, and the core relies on that
    // (`machineRoomsUnknown` returns `[]` precisely to use it).
    if (rooms.length === 0) return;
    io.to([...rooms]).emit(event, payload);
  },
  connectionsIn: async (room) => (await io.in(room).fetchSockets()).map(asConnection),
});

/**
 * §4.3's second half for a socket.io-only relay.
 *
 * Kept for callers that hold an `io` and no runtime. On a dual-stack relay prefer
 * {@link LiveRuntime.disconnectPrincipal}, which reaches the raw-WebSocket ingress too — this one
 * cannot see it, so a revoked principal would keep any raw connection it held.
 */
export const disconnectPrincipal = async (
  io: Server,
  principal: { kind: string; id: string },
  floor: number,
  event: unknown,
): Promise<number> => {
  const hub = new CompositeHub();
  hub.register(socketIoIngress(io));
  return await disconnectPrincipalIn(hub, principal, floor, event);
};

/** Register socket.io as an ingress of an existing runtime. */
export const attachSocketIoIngress = (io: Server, runtime: LiveRuntime): void => {
  const { core } = runtime;
  runtime.hub.register(socketIoIngress(io));

  io.use((socket, next) => {
    void (async () => {
      const token = typeof socket.handshake.auth.token === "string" ? socket.handshake.auth.token : null;
      const handshake = await core.authenticate(token);
      if (!handshake) {
        next(new Error("unauthorized"));
        return;
      }
      socket.data.principal = handshake.principal;
      // Kept on `socket.data` rather than in a side table: the Redis adapter serializes `data` with
      // the socket, so `disconnectPrincipal` on another node can still read the epoch this
      // connection authenticated with.
      if (handshake.visibility !== undefined) socket.data.visibility = handshake.visibility;
      next();
    })().catch(() => next(new Error("unauthorized")));
  });

  io.on("connection", (socket) => {
    const principal = socket.data.principal as Principal | undefined;
    if (!principal) {
      socket.disconnect(true);
      return;
    }
    const visibility = socket.data.visibility as Visibility | undefined;
    const handlers = core.connect(asConnection(socket), {
      principal,
      ...(visibility === undefined ? {} : { visibility }),
    });

    const { onRoom } = handlers;
    if (onRoom) {
      socket.on("room", (raw: unknown, ack?: (result: { ok: boolean }) => void) => {
        void onRoom(raw).then((result) => ack?.(result));
      });
    }
    socket.on("frame", handlers.onFrame);
    socket.on("signal", handlers.onSignal);
    const { onUplink } = handlers;
    if (onUplink) socket.on("uplink", onUplink);
    socket.on("disconnect", handlers.onDisconnect);
  });
};

/**
 * Build a live runtime and serve it over socket.io.
 *
 * Returns the runtime so a second ingress can be attached to the same rooms and the same state —
 * `attachRawWebSocketIngress` in `live-ws.ts`. Callers that only want socket.io can keep ignoring
 * the return value, which is why the signature grew a return type rather than changing.
 */
export const attachLive = (io: Server, deps: LiveDeps): LiveRuntime => {
  const runtime = createLiveRuntime(deps);
  attachSocketIoIngress(io, runtime);
  return runtime;
};
