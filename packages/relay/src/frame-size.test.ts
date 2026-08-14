import { readFile } from "node:fs/promises";
import { createServer, type Server as HttpServer } from "node:http";
import { Server, type ServerOptions } from "socket.io";
import { io as ioc, type Socket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_RELAY_FRAME_BYTES, MAX_RELAY_SOCKET_MESSAGE_BYTES, SOCKET_IO_ENVELOPE_BYTES, type RelayFrame } from "@cadre/protocol";
import { RelayAuth } from "./auth.js";
import { attachLive, RELAY_SOCKET_OPTIONS } from "./live.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { InMemoryRelayStore } from "./store.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

/** socket.io's own default `maxHttpBufferSize`, the one this relay used to inherit. */
const SOCKET_IO_DEFAULT_BYTES = 1e6;

/**
 * §7.13: what happens to a frame the relay's socket.io server considers too large.
 *
 * The answer matters more than it looks. engine.io hands `maxHttpBufferSize` to `ws` as
 * `maxPayload`, and `ws` does not drop an over-limit message — it **closes the connection**. On the
 * relay that connection is not one transfer: it is every session a client is watching, or, on the
 * daemon side, every session the machine is serving. So the ceiling being wrong is not a slow path,
 * it is collateral damage, which is why both halves are pinned here — the library default's
 * behaviour as the control, and ours as the fix.
 */
describe("relay frame size ceiling", () => {
  let store: InMemoryRelayStore;
  let auth: RelayAuth;
  let machineId: string;
  let ownerId: string;
  const servers: { io: Server; http: HttpServer }[] = [];
  const sockets: Socket[] = [];

  /** A relay listening on an ephemeral port; returns its base URL. */
  const startRelay = async (options?: Partial<ServerOptions>): Promise<string> => {
    const http = createServer();
    const io = new Server(http, options);
    attachLive(io, {
      store, auth, online: new Set(), advertisements: new Map(), presence: new InMemoryPresenceTracker(),
    });
    servers.push({ io, http });
    await new Promise<void>((resolve) => http.listen(0, resolve));
    return `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  };

  const connect = (url: string, token: string): Socket => {
    const sock = ioc(url, { auth: { token }, transports: ["websocket"], reconnection: false });
    sockets.push(sock);
    return sock;
  };
  const once = <T>(sock: Socket, event: string): Promise<T> =>
    new Promise((resolve) => sock.once(event, resolve));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

  /** A session frame whose ciphertext is `bytes` long — the shape a sealed bulk payload has. */
  const frameOf = (bytes: number): RelayFrame => ({
    type: "relay.frame", scope: "session", machineId, sessionId: "s-1",
    nonce: "n".repeat(32), ciphertext: "c".repeat(bytes),
  });

  /** A session frame whose serialized JSON is exactly `bytes` long. */
  const frameOfWireSize = (bytes: number): RelayFrame => {
    const overhead = JSON.stringify(frameOf(0)).length;
    const payload = bytes - overhead;
    expect(payload).toBeGreaterThan(0);
    const frame = frameOf(payload);
    expect(JSON.stringify(frame)).toHaveLength(bytes);
    return frame;
  };

  /** A machine uplink and an authorized viewer of `s-1`, both connected to `url`. */
  const pair = async (url: string) => {
    const machine = connect(url, await auth.issueToken({ kind: "machine", id: machineId }));
    const viewer = connect(url, await auth.issueToken({ kind: "user", id: ownerId }));
    await Promise.all([once(machine, "connect"), once(viewer, "connect")]);
    const joined = await new Promise<{ ok: boolean }>((resolve) =>
      viewer.emit("room", { type: "session.join", sessionId: "s-1" }, resolve),
    );
    expect(joined).toEqual({ ok: true });
    const received: RelayFrame[] = [];
    viewer.on("frame", (frame: RelayFrame) => received.push(frame));
    return { machine, viewer, received };
  };

  beforeEach(async () => {
    store = new InMemoryRelayStore();
    auth = new RelayAuth(SECRET);
    ownerId = (await store.bootstrapAdmin("pk-admin", "Admin"))!.id;
    machineId = (await store.createMachine("pk-m", "dev-box", ownerId)).id;
    await store.upsertSession({
      sessionId: "s-1", machineId, state: "alive" as const, status: "running",
      encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    });
  });

  afterEach(async () => {
    for (const sock of sockets) sock.disconnect();
    sockets.length = 0;
    for (const { io, http } of servers) {
      io.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
    servers.length = 0;
  });

  it("configures the ceiling explicitly, above the default it used to inherit", () => {
    expect(RELAY_SOCKET_OPTIONS.maxHttpBufferSize).toBe(MAX_RELAY_SOCKET_MESSAGE_BYTES);
    // Not merely "set": set to something the default would have refused, so a frame that works
    // here is evidence the option is doing work rather than restating the library.
    expect(MAX_RELAY_SOCKET_MESSAGE_BYTES).toBeGreaterThan(SOCKET_IO_DEFAULT_BYTES);
  });

  it("forwards a frame over socket.io's 1 MB default, and the uplink survives it", async () => {
    const url = await startRelay(RELAY_SOCKET_OPTIONS);
    const { machine, received } = await pair(url);
    const big = frameOf(SOCKET_IO_DEFAULT_BYTES + 10_000);
    expect(JSON.stringify(big).length).toBeGreaterThan(SOCKET_IO_DEFAULT_BYTES);
    expect(JSON.stringify(big).length).toBeLessThan(MAX_RELAY_SOCKET_MESSAGE_BYTES);

    machine.emit("frame", big);
    await settle();

    expect(received).toHaveLength(1);
    expect(received[0]!.ciphertext).toHaveLength(big.ciphertext.length);
    expect(machine.connected).toBe(true);

    // And the socket is still usable, not merely still nominally up.
    machine.emit("frame", frameOf(16));
    await settle();
    expect(received).toHaveLength(2);
  });

  it("(control) the library default answers the same frame by closing the socket", async () => {
    const url = await startRelay(); // no options: socket.io's 1e6 default
    const { machine, received } = await pair(url);
    const closed = once<string>(machine, "disconnect");

    machine.emit("frame", frameOf(SOCKET_IO_DEFAULT_BYTES + 10_000));
    await settle();

    expect(received).toHaveLength(0); // nothing was forwarded
    expect(machine.connected).toBe(false);
    await closed; // the whole uplink went, not just the frame
  });

  /**
   * The ceiling is applied to the **framed** packet, `42["frame",<frame>]`, not to the frame a
   * sender serializes. A sender that measured its own frame against `MAX_RELAY_SOCKET_MESSAGE_BYTES`
   * would therefore pass a frame twelve bytes under it and still be disconnected — the whole defect,
   * moved into a narrower window rather than removed. These two pin the reserve that closes it.
   */
  describe("the socket.io framing reserve", () => {
    it("carries a frame at exactly the sender's budget", async () => {
      const url = await startRelay(RELAY_SOCKET_OPTIONS);
      const { machine, received } = await pair(url);

      machine.emit("frame", frameOfWireSize(MAX_RELAY_FRAME_BYTES));
      await settle();

      expect(received).toHaveLength(1);
      expect(machine.connected).toBe(true);
    });

    it("closes on a frame that fits the ceiling but not the packet", async () => {
      const url = await startRelay(RELAY_SOCKET_OPTIONS);
      const { machine, received } = await pair(url);

      // Exactly the server's ceiling as a frame, so `42["frame",…]` is over it by the framing.
      machine.emit("frame", frameOfWireSize(MAX_RELAY_SOCKET_MESSAGE_BYTES));
      await settle();

      expect(received).toHaveLength(0);
      expect(machine.connected).toBe(false);
    });

    it("reserves more than the framing actually costs", () => {
      const frame = frameOf(16);
      // What engine.io + socket.io put around the argument: "4" MESSAGE, "2" EVENT, the event
      // name, the array. Measured rather than asserted from the spec.
      const framed = `42${JSON.stringify(["frame", frame])}`;
      expect(framed.length - JSON.stringify(frame).length).toBeLessThanOrEqual(SOCKET_IO_ENVELOPE_BYTES);
    });
  });

  /**
   * The guard the *original* defect needed. `RELAY_SOCKET_OPTIONS` existing and being right proves
   * nothing if `server.ts` stops passing it, and every other test here builds its own server — the
   * exact blind spot that let `maxHttpBufferSize` go unset in the first place.
   */
  it("is what the production server is constructed with", async () => {
    const source = await readFile(new URL("./server.ts", import.meta.url), "utf8");
    const constructions = source.match(/new Server\([^)]*\)/g) ?? [];
    expect(constructions).toHaveLength(1);
    expect(constructions[0]).toContain("RELAY_SOCKET_OPTIONS");
  });
});
