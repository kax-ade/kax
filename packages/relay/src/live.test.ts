import { createServer } from "node:http";
import { SignJWT } from "jose";
import { Server } from "socket.io";
import { io as ioc, type Socket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MachineAdvertisements } from "./advertisements.js";
import { RelayAuth } from "./auth.js";
import { attachLive } from "./live.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { InMemoryRelayStore } from "./store.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

describe("relay live layer", () => {
  let httpServer: ReturnType<typeof createServer>;
  let io: Server;
  let store: InMemoryRelayStore;
  let auth: RelayAuth;
  let online: Set<string>;
  let advertisements: MachineAdvertisements;
  let port: number;
  let adminId: string;
  let machineId: string;
  const sockets: Socket[] = [];

  const connect = (token: string): Socket => {
    const sock = ioc(`http://127.0.0.1:${port}`, { auth: { token }, transports: ["websocket"] });
    sockets.push(sock);
    return sock;
  };
  const once = <T>(sock: Socket, event: string): Promise<T> =>
    new Promise((resolve) => sock.once(event, resolve));
  const registryEvent = <T>(sock: Socket, predicate: (event: T) => boolean): Promise<T> =>
    new Promise((resolve) => {
      const handler = (event: T) => {
        if (!predicate(event)) return;
        sock.off("registry", handler);
        resolve(event);
      };
      sock.on("registry", handler);
    });

  beforeEach(async () => {
    store = new InMemoryRelayStore();
    auth = new RelayAuth(SECRET);
    online = new Set();
    advertisements = new Map();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    adminId = admin!.id;
    machineId = (await store.createMachine("pk-m", "dev-box", admin!.id)).id;
    httpServer = createServer();
    io = new Server(httpServer);
    attachLive(io, { store, auth, online, advertisements, presence: new InMemoryPresenceTracker() });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    port = (httpServer.address() as { port: number }).port;
  });

  afterEach(async () => {
    for (const sock of sockets) sock.disconnect();
    sockets.length = 0;
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("rejects connections without a valid token", async () => {
    const sock = ioc(`http://127.0.0.1:${port}`, { auth: { token: "garbage" }, transports: ["websocket"] });
    sockets.push(sock);
    const err = await new Promise<Error>((resolve) => sock.once("connect_error", resolve));
    expect(err.message).toBe("unauthorized");
  });

  /**
   * "garbage" above only proves the handshake checks the *signature*. The middleware hands whatever
   * `checkToken` returns straight to `socket.data.principal`, and everything downstream branches on
   * `principal.kind`, so a correctly signed token with a missing or bogus `kind` must not get past
   * the handshake either. Forged with the relay's own secret rather than `issueToken`, which cannot
   * produce these shapes.
   */
  it("rejects a correctly signed token whose kind claim is absent or unrecognised", async () => {
    const forge = async (claims: Record<string, unknown>, subject: string): Promise<string> =>
      await new SignJWT(claims)
        .setProtectedHeader({ alg: "HS256" })
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(SECRET);
    // Racing `connect` against `connect_error` so an accepted token fails immediately and says so,
    // rather than hanging until the suite timeout with no indication of what happened.
    const outcome = async (token: string): Promise<string> => {
      const sock = connect(token);
      return await new Promise<string>((resolve) => {
        sock.once("connect", () => resolve("connected"));
        sock.once("connect_error", (err: Error) => resolve(`refused:${err.message}`));
      });
    };

    for (const claims of [{}, { kind: null }, { kind: "admin" }, { kind: "User" }, { kind: 1 }]) {
      expect(await outcome(await forge(claims, adminId)), JSON.stringify(claims)).toBe("refused:unauthorized");
      expect(await outcome(await forge(claims, machineId)), JSON.stringify(claims)).toBe("refused:unauthorized");
    }

    // Control: the same forging with a valid kind connects, so the refusals are the kind guard.
    expect(await outcome(await forge({ kind: "user" }, adminId))).toBe("connected");
    expect(await outcome(await forge({ kind: "machine" }, machineId))).toBe("connected");
  });

  it("marks a machine online, ingests its hello snapshot, and notifies clients", async () => {
    const userToken = await auth.issueToken({ kind: "user", id: "u-1" });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const client = connect(userToken);
    await once(client, "connect");
    const onlineEvent = once<unknown>(client, "registry");
    const machine = connect(machineToken);
    await once(machine, "connect");
    expect(await onlineEvent).toEqual({
      type: "registry.machine.online",
      machine: { machineId, name: "dev-box", online: true, lastSeenAt: expect.any(String), capabilities: [] },
    });
    const upsertEvent = once<{ type: string; session: { sessionId: string } }>(client, "registry");
    machine.emit("uplink", {
      type: "uplink.hello",
      sessions: [{
        sessionId: "s-1", machineId, state: "alive" as const, status: "running",
        encryptedMeta: "blob", updatedAt: new Date().toISOString(),
      }],
    });
    const upsert = await upsertEvent;
    expect(upsert.type).toBe("registry.session.upsert");
    expect(upsert.session.sessionId).toBe("s-1");
    expect(online.has(machineId)).toBe(true);
    expect(await store.listSessions(machineId)).toHaveLength(1);
  });

  it("stores hello capabilities and re-broadcasts machine online with them", async () => {
    const userToken = await auth.issueToken({ kind: "user", id: "u-1" });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const client = connect(userToken);
    await once(client, "connect");
    const initialOnline = registryEvent<{ type: string; machine: { machineId: string; capabilities: string[] } }>(
      client,
      (event) => event.type === "registry.machine.online" && event.machine.machineId === machineId,
    );
    const machine = connect(machineToken);
    await once(machine, "connect");
    expect((await initialOnline).machine.capabilities).toEqual([]);

    const refreshedOnline = registryEvent<{ type: string; machine: { machineId: string; capabilities: string[] } }>(
      client,
      (event) => event.type === "registry.machine.online" && event.machine.machineId === machineId,
    );
    machine.emit("uplink", { type: "uplink.hello", sessions: [], capabilities: ["claude", "codex"] });
    expect(await refreshedOnline).toEqual({
      type: "registry.machine.online",
      machine: { machineId, name: "dev-box", online: true, lastSeenAt: expect.any(String), capabilities: ["claude", "codex"] },
    });
    expect(advertisements.get(machineId)).toEqual({ capabilities: ["claude", "codex"] });
  });

  it("defaults missing hello capabilities to an empty list", async () => {
    const userToken = await auth.issueToken({ kind: "user", id: "u-1" });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const client = connect(userToken);
    await once(client, "connect");
    const initialOnline = registryEvent<{ type: string; machine: { machineId: string } }>(
      client,
      (event) => event.type === "registry.machine.online" && event.machine.machineId === machineId,
    );
    const machine = connect(machineToken);
    await once(machine, "connect");
    await initialOnline;

    const refreshedOnline = registryEvent<{ type: string; machine: { machineId: string; capabilities: string[] } }>(
      client,
      (event) => event.type === "registry.machine.online" && event.machine.machineId === machineId,
    );
    machine.emit("uplink", { type: "uplink.hello", sessions: [] });
    expect((await refreshedOnline).machine.capabilities).toEqual([]);
    expect(advertisements.get(machineId)).toEqual({ capabilities: [] });
  });

  /**
   * The half of the mode advertisement that has to survive the hop.
   *
   * CADRE is a multi-machine control plane, so "can that machine run a terminal?" is asked about a
   * machine the client has never had a socket to. If the relay drops `adapters` out of `uplink.hello`,
   * every relay-attached client sees the field absent and falls back to a client-side constant — which
   * is precisely the guess the field was added to remove, and it is wrong exactly where it matters
   * (a daemon whose `node-pty` failed to load looks identical to a healthy one in a `Vendor[]`).
   */
  it("carries hello adapters through to the machine online broadcast", async () => {
    const userToken = await auth.issueToken({ kind: "user", id: "u-1" });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const client = connect(userToken);
    await once(client, "connect");
    const initialOnline = registryEvent<{ type: string; machine: { machineId: string } }>(
      client,
      (event) => event.type === "registry.machine.online" && event.machine.machineId === machineId,
    );
    const machine = connect(machineToken);
    await once(machine, "connect");
    await initialOnline;

    const refreshedOnline = registryEvent<{ type: string; machine: { machineId: string; adapters?: unknown } }>(
      client,
      (event) => event.type === "registry.machine.online" && event.machine.machineId === machineId,
    );
    machine.emit("uplink", {
      type: "uplink.hello",
      sessions: [],
      capabilities: ["claude", "codex"],
      adapters: [{ vendor: "claude", mode: "sdk" }, { vendor: "claude", mode: "pty" }, { vendor: "codex", mode: "sdk" }],
    });
    expect((await refreshedOnline).machine.adapters).toEqual([
      { vendor: "claude", mode: "sdk" },
      { vendor: "claude", mode: "pty" },
      { vendor: "codex", mode: "sdk" },
    ]);
    expect(advertisements.get(machineId)).toEqual({
      capabilities: ["claude", "codex"],
      adapters: [{ vendor: "claude", mode: "sdk" }, { vendor: "claude", mode: "pty" }, { vendor: "codex", mode: "sdk" }],
    });
  });

  /**
   * Absent stays absent, and present-and-empty stays present — the additive contract, at the hop.
   *
   * `capabilities` may be defaulted to `[]` because the vendor list has no third state, but `adapters`
   * has one: an older uplink says nothing, and a current uplink with no adapters says "none". Emitting
   * `[]` for the first would report an older daemon as able to execute nothing.
   */
  it("omits adapters entirely for an uplink that advertises none, and keeps an explicit empty list", async () => {
    const userToken = await auth.issueToken({ kind: "user", id: "u-1" });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const client = connect(userToken);
    await once(client, "connect");
    const initialOnline = registryEvent<{ type: string; machine: { machineId: string } }>(
      client,
      (event) => event.type === "registry.machine.online" && event.machine.machineId === machineId,
    );
    const machine = connect(machineToken);
    await once(machine, "connect");
    await initialOnline;

    const silent = registryEvent<{ type: string; machine: Record<string, unknown> }>(
      client,
      (event) => event.type === "registry.machine.online" && event.machine.machineId === machineId,
    );
    machine.emit("uplink", { type: "uplink.hello", sessions: [], capabilities: ["claude"] });
    expect(Object.prototype.hasOwnProperty.call((await silent).machine, "adapters")).toBe(false);
    expect(advertisements.get(machineId)).toEqual({ capabilities: ["claude"] });

    const declared = registryEvent<{ type: string; machine: { machineId: string; adapters?: unknown } }>(
      client,
      (event) => event.type === "registry.machine.online" && event.machine.machineId === machineId,
    );
    machine.emit("uplink", { type: "uplink.hello", sessions: [], capabilities: ["claude"], adapters: [] });
    expect((await declared).machine.adapters).toEqual([]);
    expect(advertisements.get(machineId)).toEqual({ capabilities: ["claude"], adapters: [] });
  });

  /**
   * The path rules have to survive the hop for the same reason the adapters do (#33).
   *
   * A relay client has never had a socket to this machine and cannot sniff its OS; without this the
   * client falls back to the platform it is rendering on, and a Linux desktop cannot open a single
   * file on a Windows machine. Absent stays absent - an older daemon says nothing, and a relay that
   * invented a default would be making the same guess one hop earlier.
   */
  it("carries the hello path style through, and leaves it absent when the uplink says nothing", async () => {
    const userToken = await auth.issueToken({ kind: "user", id: "u-1" });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const client = connect(userToken);
    await once(client, "connect");
    const initialOnline = registryEvent<{ type: string; machine: { machineId: string } }>(
      client,
      (event) => event.type === "registry.machine.online" && event.machine.machineId === machineId,
    );
    const machine = connect(machineToken);
    await once(machine, "connect");
    await initialOnline;

    const declared = registryEvent<{ type: string; machine: { machineId: string; pathStyle?: unknown } }>(
      client,
      (event) => event.type === "registry.machine.online" && event.machine.machineId === machineId,
    );
    machine.emit("uplink", { type: "uplink.hello", sessions: [], capabilities: ["claude"], pathStyle: "windows" });
    expect((await declared).machine.pathStyle).toBe("windows");
    expect(advertisements.get(machineId)).toEqual({ capabilities: ["claude"], pathStyle: "windows" });

    const silent = registryEvent<{ type: string; machine: Record<string, unknown> }>(
      client,
      (event) => event.type === "registry.machine.online" && event.machine.machineId === machineId,
    );
    machine.emit("uplink", { type: "uplink.hello", sessions: [], capabilities: ["claude"] });
    expect(Object.prototype.hasOwnProperty.call((await silent).machine, "pathStyle")).toBe(false);
    expect(advertisements.get(machineId)).toEqual({ capabilities: ["claude"] });
  });

  it("ignores cross-machine advertisements", async () => {
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const machine = connect(machineToken);
    await once(machine, "connect");
    machine.emit("uplink", {
      type: "uplink.session.upsert",
      session: {
        sessionId: "s-evil", machineId: "someone-else", state: "alive" as const,
        status: "running", encryptedMeta: "x", updatedAt: new Date().toISOString(),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await store.listSessions("someone-else")).toHaveLength(0);
  });

  it("ingests only own sessions from a mixed hello", async () => {
    const userToken = await auth.issueToken({ kind: "user", id: "u-1" });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const client = connect(userToken);
    await once(client, "connect");
    const onlineEvent = once<unknown>(client, "registry");
    const machine = connect(machineToken);
    await once(machine, "connect");
    await onlineEvent;
    const upsertEvent = once<unknown>(client, "registry");
    machine.emit("uplink", {
      type: "uplink.hello",
      sessions: [
        {
          sessionId: "s-own", machineId, state: "alive" as const, status: "running",
          encryptedMeta: "own", updatedAt: new Date().toISOString(),
        },
        {
          sessionId: "s-foreign", machineId: "someone-else", state: "alive" as const,
          status: "running", encryptedMeta: "foreign", updatedAt: new Date().toISOString(),
        },
      ],
    });
    await upsertEvent;
    expect(await store.listSessions(machineId)).toHaveLength(1);
    expect(await store.listSessions("someone-else")).toHaveLength(0);
  });

  it("ignores removal of foreign sessions", async () => {
    const foreignMachineId = (await store.createMachine("pk-foreign", "foreign-box", adminId)).id;
    await store.upsertSession({
      sessionId: "s-foreign", machineId: foreignMachineId, state: "alive" as const,
      status: "running", encryptedMeta: "foreign", updatedAt: new Date().toISOString(),
    });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const machine = connect(machineToken);
    await once(machine, "connect");
    machine.emit("uplink", { type: "uplink.session.removed", sessionId: "s-foreign" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await store.listSessions(foreignMachineId)).toHaveLength(1);
  });

  it("broadcasts machine.offline on disconnect", async () => {
    const userToken = await auth.issueToken({ kind: "user", id: "u-1" });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const client = connect(userToken);
    await once(client, "connect");
    const onlineEvent = once<unknown>(client, "registry");
    const machine = connect(machineToken);
    await once(machine, "connect");
    await onlineEvent;
    const offlineEvent = once<{ type: string; machineId: string }>(client, "registry");
    machine.disconnect();
    const offline = await offlineEvent;
    expect(offline).toEqual({ type: "registry.machine.offline", machineId });
    expect(online.has(machineId)).toBe(false);
  });

  describe("writer lease (F1)", () => {
    const helloWith = (lease: { fenceEpoch: number; writerId: string }) => ({
      type: "uplink.hello", sessions: [], capabilities: [], ...lease,
    });

    it("records the lease a claiming uplink presents", async () => {
      const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
      await once(machine, "connect");
      machine.emit("uplink", helloWith({ fenceEpoch: 3, writerId: "w-a" }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await store.getMachineFence(machineId)).toMatchObject({ fenceEpoch: 3, writerId: "w-a", conflictCount: 0 });
    });

    it("fences the previous uplink when a higher lease arrives, and disconnects it", async () => {
      const token = await auth.issueToken({ kind: "machine", id: machineId });
      const first = connect(token);
      await once(first, "connect");
      first.emit("uplink", helloWith({ fenceEpoch: 1, writerId: "w-a" }));
      await new Promise((resolve) => setTimeout(resolve, 50));

      const fenced = once<{ type: string; reason: string; fenceEpoch: number; machineId: string }>(first, "fenced");
      const disconnected = once<string>(first, "disconnect");
      const second = connect(token);
      await once(second, "connect");
      second.emit("uplink", helloWith({ fenceEpoch: 2, writerId: "w-b" }));

      expect(await fenced).toEqual({
        type: "machine.fenced", machineId, reason: "identity-fenced", fenceEpoch: 2,
      });
      await disconnected;
      expect(await store.getMachineFence(machineId)).toMatchObject({ fenceEpoch: 2, writerId: "w-b", conflictCount: 1 });
    });

    it("fences a stale uplink that claims an epoch it no longer holds", async () => {
      const token = await auth.issueToken({ kind: "machine", id: machineId });
      await store.claimMachineFence({ machineId, fenceEpoch: 5, writerId: "w-b", now: Date.now() });
      const loser = connect(token);
      await once(loser, "connect");
      const fenced = once<{ fenceEpoch: number }>(loser, "fenced");
      const disconnected = once<string>(loser, "disconnect");
      loser.emit("uplink", helloWith({ fenceEpoch: 4, writerId: "w-a" }));
      expect((await fenced).fenceEpoch).toBe(5);
      await disconnected;
      // The loser's hello is dropped whole: it must not repopulate the registry either.
      expect(await store.getMachineFence(machineId)).toMatchObject({ fenceEpoch: 5, writerId: "w-b" });
    });

    it("does not fence a reconnect from the daemon that already holds the lease", async () => {
      const token = await auth.issueToken({ kind: "machine", id: machineId });
      const lease = { fenceEpoch: 1, writerId: "w-a" };
      const first = connect(token);
      await once(first, "connect");
      first.emit("uplink", helloWith(lease));
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Same process, new socket after an unclean close - the case that makes "refuse a
      // second concurrent uplink" wrong. It must be admitted, and it must not fence itself.
      let fencedEvents = 0;
      const second = connect(token);
      second.on("fenced", () => { fencedEvents += 1; });
      first.on("fenced", () => { fencedEvents += 1; });
      await once(second, "connect");
      second.emit("uplink", {
        ...helloWith(lease),
        sessions: [{
          sessionId: "s-live", machineId, state: "alive" as const, status: "running",
          encryptedMeta: "blob", updatedAt: new Date().toISOString(),
        }],
      });
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(fencedEvents).toBe(0);
      expect(second.connected).toBe(true);
      expect(await store.listSessions(machineId)).toHaveLength(1);
      expect(await store.getMachineFence(machineId)).toMatchObject({ fenceEpoch: 1, writerId: "w-a", conflictCount: 0 });
    });

    it("leaves an older daemon that presents no lease alone", async () => {
      const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
      await once(machine, "connect");
      let fencedEvents = 0;
      machine.on("fenced", () => { fencedEvents += 1; });
      machine.emit("uplink", { type: "uplink.hello", sessions: [], capabilities: [] });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(fencedEvents).toBe(0);
      expect(await store.getMachineFence(machineId)).toMatchObject({ fenceEpoch: 0, conflictCount: 0 });
    });
  });
});
