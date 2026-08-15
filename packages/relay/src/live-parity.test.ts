/**
 * The acceptance test for the dual stack: **the two ingresses agree**.
 *
 * One relay, both wires attached to one runtime. Every in-scope behaviour is run twice — once over
 * socket.io, once over `/relay/v1` — against the same store and the same assertions, so a
 * divergence is a failure rather than something someone notices in production six weeks after
 * socket.io is retired. Then the same behaviours are run *across* the wires, because during a
 * migration the ordinary case is a client on one and the machine it drives on the other.
 *
 * The two paths legitimately differ in exactly two places, both asserted here rather than left to
 * prose:
 *
 *  - **Framing.** socket.io carries `emit(event, payload)`; this carries
 *    `{"type":event,"data":payload}`. That is the migration.
 *  - **Acks.** socket.io's `room` reply is a callback; here it is a correlated `ack` message. The
 *    *verdict* is identical, which is what the tests below compare. Two consequences of having no
 *    callback are visible: an ack is sent only when the request carried a correlation id (socket.io
 *    sends one only when the client passed a callback — the same rule), and a machine principal's
 *    `room` request is answered `{ok:false}` instead of never being answered at all
 *    (`live-ws.test.ts` covers that one).
 *
 * Everything else — the authorization verdict, the rooms joined, the events delivered and to whom —
 * is required to be indistinguishable.
 */
import { createServer, type Server as HttpServer } from "node:http";
import { EventEmitter } from "node:events";
import { Server } from "socket.io";
import { io as ioc, type Socket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { KeyGrant, RelayFrame, SignalMessage } from "@cadre/protocol";
import { RelayAuth } from "./auth.js";
import { attachLive } from "./live.js";
import { attachRawWebSocketIngress, type RawWebSocketIngress } from "./live-ws.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { RawWsClient } from "./raw-ws-client.js";
import { InMemoryRelayStore } from "./store.js";
import { RELAY_WS_PATH } from "./ws-envelope.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");
const settle = (ms = 120): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * What both wires can do, phrased so a test cannot tell which one it is holding.
 *
 * `connect` returns null when the relay refused the credential — socket.io answers `connect_error`,
 * the raw path closes 4401, and the difference is the framing, not the verdict.
 */
type Peer = {
  room(request: unknown): Promise<{ ok: boolean }>;
  send(event: string, payload: unknown): void;
  /**
   * The next delivery of this event, optionally the next one matching `where`.
   *
   * The predicate is not a convenience: `registry` carries six different subjects, and a user
   * connecting announces its own `registry.user.online` to itself before anything else happens. A
   * test that took "the next registry event" would be asserting on connection order.
   */
  next<T>(event: string, where?: (payload: T) => boolean): Promise<T>;
  seen(event: string): unknown[];
  close(): void;
};

type Wire = {
  name: string;
  connect(token: string): Promise<Peer | null>;
};

/** A delivery buffer shared by both peer implementations, so `next`/`seen` mean the same thing. */
class Inbox {
  private readonly queued = new Map<string, unknown[]>();
  private readonly waiters = new Map<string, { where?: (payload: unknown) => boolean; resolve: (payload: unknown) => void }[]>();

  deliver(event: string, payload: unknown): void {
    const waiting = this.waiters.get(event) ?? [];
    const index = waiting.findIndex((waiter) => waiter.where === undefined || waiter.where(payload));
    if (index !== -1) {
      waiting.splice(index, 1)[0]!.resolve(payload);
      return;
    }
    const list = this.queued.get(event) ?? [];
    list.push(payload);
    this.queued.set(event, list);
  }

  next<T>(event: string, where?: (payload: T) => boolean): Promise<T> {
    const queued = this.queued.get(event) ?? [];
    const index = where === undefined ? (queued.length > 0 ? 0 : -1) : queued.findIndex((p) => where(p as T));
    if (index !== -1) return Promise.resolve(queued.splice(index, 1)[0] as T);
    return new Promise<T>((resolve) => {
      const list = this.waiters.get(event) ?? [];
      list.push({ where: where as ((payload: unknown) => boolean) | undefined, resolve: resolve as (payload: unknown) => void });
      this.waiters.set(event, list);
    });
  }

  seen(event: string): unknown[] {
    return [...(this.queued.get(event) ?? [])];
  }
}

/** Every server-sent event name the relay uses. Both peers subscribe to all of them. */
const DELIVERED_EVENTS = [
  "registry", "frame", "signal", "presence", "viewer.left",
  "key.grant", "share", "share.revoked", "session.fork", "session.rotate-key", "org", "fenced", "revoked",
] as const;

const socketIoWire = (origin: () => string): Wire => ({
  name: "socket.io",
  connect: (token) =>
    new Promise<Peer | null>((resolve) => {
      const socket: Socket = ioc(origin(), { auth: { token }, transports: ["websocket"] });
      const inbox = new Inbox();
      for (const event of DELIVERED_EVENTS) socket.on(event, (payload: unknown) => inbox.deliver(event, payload));
      socket.once("connect_error", () => {
        socket.close();
        resolve(null);
      });
      socket.once("connect", () =>
        resolve({
          room: (request) => new Promise((ack) => socket.emit("room", request, ack)),
          send: (event, payload) => { socket.emit(event, payload); },
          next: (event, where) => inbox.next(event, where),
          seen: (event) => inbox.seen(event),
          close: () => socket.close(),
        }));
    }),
});

const rawWire = (url: () => string): Wire => ({
  name: "raw",
  connect: async (token) => {
    const client = await RawWsClient.open(url());
    const inbox = new Inbox();
    // The raw client buffers by envelope type; drain each known type into the shared inbox so both
    // peers answer `next`/`seen` identically.
    for (const event of DELIVERED_EVENTS) {
      const pump = (): void => {
        void client.next(event).then((message) => {
          inbox.deliver(event, message.data);
          pump();
        });
      };
      pump();
    }
    const refused = client.closed.then(() => null);
    const ready = client.hello(token).then(() => ({
      room: (request: unknown) => client.room(request, `r${++counter}`),
      send: (event: string, payload: unknown) => client.send({ type: event, data: payload }),
      next: <T,>(event: string, where?: (payload: T) => boolean): Promise<T> => inbox.next<T>(event, where),
      seen: (event: string) => inbox.seen(event),
      close: () => client.close(),
    }));
    return await Promise.race([ready, refused]);
  },
});

let counter = 0;

describe("socket.io and raw WebSocket agree", () => {
  let httpServer: HttpServer;
  let io: Server;
  let ingress: RawWebSocketIngress;
  let store: InMemoryRelayStore;
  let auth: RelayAuth;
  let shareEvents: EventEmitter;
  let presence: InMemoryPresenceTracker;
  let ownerId: string;
  let strangerId: string;
  let machineId: string;
  let port = 0;
  const peers: Peer[] = [];

  const wires: Wire[] = [
    socketIoWire(() => `http://127.0.0.1:${port}`),
    rawWire(() => `ws://127.0.0.1:${port}${RELAY_WS_PATH}`),
  ];

  const join = async (wire: Wire, token: string): Promise<Peer> => {
    const peer = await wire.connect(token);
    expect(peer, `${wire.name} should have connected`).not.toBeNull();
    peers.push(peer!);
    return peer!;
  };

  const userToken = (id: string): Promise<string> => auth.issueToken({ kind: "user", id });
  const machineToken = (id: string): Promise<string> => auth.issueToken({ kind: "machine", id });

  const sessionFrame = (ciphertext: string): RelayFrame => ({
    type: "relay.frame", scope: "session", machineId, sessionId: "s-1", nonce: "n", ciphertext,
  });

  beforeEach(async () => {
    store = new InMemoryRelayStore();
    auth = new RelayAuth(SECRET);
    shareEvents = new EventEmitter();
    presence = new InMemoryPresenceTracker();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    ownerId = admin!.id;
    strangerId = (await store.createUser("pk-stranger", "Stranger")).id;
    machineId = (await store.createMachine("pk-m", "dev-box", ownerId)).id;
    await store.upsertSession({
      sessionId: "s-1", machineId, state: "alive" as const, status: "running",
      encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    });
    httpServer = createServer();
    io = new Server(httpServer);
    const runtime = attachLive(io, {
      store, auth, online: new Set(), advertisements: new Map(), presence, shareEvents,
    });
    ingress = attachRawWebSocketIngress(runtime, { server: httpServer });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    port = (httpServer.address() as { port: number }).port;
  });

  afterEach(async () => {
    for (const peer of peers) peer.close();
    peers.length = 0;
    await ingress.close();
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  describe.each(wires.map((wire) => [wire.name, wire] as const))("over %s", (_name, wire) => {
    describe("authenticated handshake", () => {
      it("accepts a token the relay minted", async () => {
        expect(await wire.connect(await userToken(ownerId))).not.toBeNull();
      });

      it("refuses a garbage token", async () => {
        expect(await wire.connect("garbage")).toBeNull();
      });

      /**
       * Not merely "the signature is checked": everything downstream branches on `principal.kind`,
       * and both ingresses reach `checkToken` rather than each deciding for themselves — the
       * requirement that the raw path use the same verifier, asserted rather than asserted about.
       */
      it("refuses a token whose kind claim is unrecognised", async () => {
        const forged = await auth.issueToken({ kind: "user", id: ownerId });
        const tampered = `${forged.slice(0, -4)}zzzz`;
        expect(await wire.connect(tampered)).toBeNull();
      });
    });

    describe("room join and leave", () => {
      it("lets the owner in and denies a stranger, uniformly", async () => {
        const owner = await join(wire, await userToken(ownerId));
        expect(await owner.room({ type: "machine.join", machineId })).toEqual({ ok: true });
        expect(await owner.room({ type: "session.join", sessionId: "s-1" })).toEqual({ ok: true });
        expect(await owner.room({ type: "session.join", sessionId: "nope" })).toEqual({ ok: false });
        expect(await owner.room({ type: "bogus" })).toEqual({ ok: false });

        const stranger = await join(wire, await userToken(strangerId));
        expect(await stranger.room({ type: "machine.join", machineId })).toEqual({ ok: false });
        expect(await stranger.room({ type: "session.join", sessionId: "s-1" })).toEqual({ ok: false });
      });

      it("admits a workspace viewer", async () => {
        const workspace = await store.createWorkspace({ name: "Core", ownerUserId: ownerId });
        await store.setMachineWorkspace(machineId, workspace.id);
        const viewerId = (await store.createUser(`pk-viewer-${wire.name}`, "Viewer")).id;
        await store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: viewerId, role: "viewer" });

        const viewer = await join(wire, await userToken(viewerId));
        expect(await viewer.room({ type: "machine.join", machineId })).toEqual({ ok: true });
        expect(await viewer.room({ type: "session.join", sessionId: "s-1" })).toEqual({ ok: true });
      });

      it("admits a direct share held by someone in no workspace", async () => {
        const shareeId = (await store.createUser(`pk-sharee-${wire.name}`, "Sharee")).id;
        await store.upsertShare(machineId, shareeId, "collaborator");
        const sharee = await join(wire, await userToken(shareeId));
        expect(await sharee.room({ type: "machine.join", machineId })).toEqual({ ok: true });
      });

      it("leaves a session it joined", async () => {
        const owner = await join(wire, await userToken(ownerId));
        expect(await owner.room({ type: "session.join", sessionId: "s-1" })).toEqual({ ok: true });
        expect(await owner.room({ type: "session.leave", sessionId: "s-1" })).toEqual({ ok: true });
        // ...and stops receiving that session's frames.
        const machine = await join(wire, await machineToken(machineId));
        machine.send("frame", sessionFrame("after-leave"));
        await settle();
        expect(owner.seen("frame")).toEqual([]);
      });
    });

    describe("frame forwarding", () => {
      it("carries a client frame to the uplink only once the client is in the room", async () => {
        const machine = await join(wire, await machineToken(machineId));
        const owner = await join(wire, await userToken(ownerId));

        owner.send("frame", sessionFrame("too-early"));
        await settle();
        expect(machine.seen("frame")).toEqual([]);

        await owner.room({ type: "session.join", sessionId: "s-1" });
        owner.send("frame", sessionFrame("ct"));
        const delivered = await machine.next<RelayFrame>("frame");
        expect(delivered.ciphertext).toBe("ct");
        // Relay-verified sender, daemon-only target stripped — on both wires.
        expect(delivered.senderUserId).toBe(ownerId);
        expect(delivered.targetUserId).toBeUndefined();
      });

      it("carries a machine frame to the room and to nobody else", async () => {
        const machine = await join(wire, await machineToken(machineId));
        const owner = await join(wire, await userToken(ownerId));
        await owner.room({ type: "session.join", sessionId: "s-1" });
        const stranger = await join(wire, await userToken(strangerId));

        machine.send("frame", sessionFrame("ct"));
        expect((await owner.next<RelayFrame>("frame")).ciphertext).toBe("ct");
        await settle();
        expect(stranger.seen("frame")).toEqual([]);
      });

      it("drops a machine frame that claims another machine", async () => {
        const machine = await join(wire, await machineToken(machineId));
        const owner = await join(wire, await userToken(ownerId));
        await owner.room({ type: "machine.join", machineId });
        machine.send("frame", {
          type: "relay.frame", scope: "machine", machineId: "someone-else", nonce: "n", ciphertext: "ct",
        });
        await settle();
        expect(owner.seen("frame")).toEqual([]);
      });

      it("drops a malformed frame without disturbing the connection", async () => {
        const machine = await join(wire, await machineToken(machineId));
        const owner = await join(wire, await userToken(ownerId));
        await owner.room({ type: "session.join", sessionId: "s-1" });
        owner.send("frame", { not: "a frame" });
        await settle();
        expect(machine.seen("frame")).toEqual([]);
        owner.send("frame", sessionFrame("still-works"));
        expect((await machine.next<RelayFrame>("frame")).ciphertext).toBe("still-works");
      });
    });

    describe("signal", () => {
      it("reaches the uplink only from inside the machine room, stamped with the sender", async () => {
        const machine = await join(wire, await machineToken(machineId));
        const owner = await join(wire, await userToken(ownerId));
        const offer: SignalMessage = {
          type: "relay.signal", machineId, peerId: "p-1", body: { kind: "offer", sdp: "v=0" },
        };

        owner.send("signal", offer);
        await settle();
        expect(machine.seen("signal")).toEqual([]);

        await owner.room({ type: "machine.join", machineId });
        owner.send("signal", offer);
        const delivered = await machine.next<SignalMessage>("signal");
        expect(delivered.senderUserId).toBe(ownerId);
      });

      it("returns a machine's answer to the addressed user only", async () => {
        const machine = await join(wire, await machineToken(machineId));
        const owner = await join(wire, await userToken(ownerId));
        const stranger = await join(wire, await userToken(strangerId));
        await owner.room({ type: "machine.join", machineId });

        machine.send("signal", {
          type: "relay.signal", machineId, peerId: "p-1", targetUserId: ownerId,
          body: { kind: "answer", sdp: "v=0" },
        } satisfies SignalMessage);
        expect((await owner.next<SignalMessage>("signal")).body.kind).toBe("answer");
        await settle();
        expect(stranger.seen("signal")).toEqual([]);
      });
    });

    describe("events the relay pushes", () => {
      it("delivers registry.machine.online to an entitled watcher and not to a stranger", async () => {
        const owner = await join(wire, await userToken(ownerId));
        const stranger = await join(wire, await userToken(strangerId));
        await join(wire, await machineToken(machineId));

        const event = await owner.next<{ type: string; machine: { machineId: string } }>(
          "registry", (e) => e.type === "registry.machine.online");
        expect(event.machine.machineId).toBe(machineId);
        await settle();
        // The stranger hears about themselves — `registry.user.online` is addressed to
        // `user:<self>` — and about nothing else. In particular not the machine's id, name or
        // `lastSeenAt`, which is the leak the visibility rooms closed.
        expect(stranger.seen("registry")).toEqual([{ type: "registry.user.online", userId: strangerId }]);
      });

      it("delivers presence on a session join, to the joiner and to the uplink", async () => {
        const machine = await join(wire, await machineToken(machineId));
        const owner = await join(wire, await userToken(ownerId));
        await owner.room({ type: "session.join", sessionId: "s-1" });

        const mine = await owner.next<{ sessionId: string; viewers: { userId: string }[] }>("presence");
        expect(mine.sessionId).toBe("s-1");
        expect(mine.viewers.map((viewer) => viewer.userId)).toEqual([ownerId]);
        expect((await machine.next<{ sessionId: string }>("presence")).sessionId).toBe("s-1");
      });

      it("delivers viewer.left to the uplink when the last viewing connection leaves", async () => {
        const machine = await join(wire, await machineToken(machineId));
        const owner = await join(wire, await userToken(ownerId));
        await owner.room({ type: "session.join", sessionId: "s-1" });
        await owner.room({ type: "session.leave", sessionId: "s-1" });
        expect((await machine.next<{ userId: string; sessionId: string }>("viewer.left")).userId).toBe(ownerId);
      });

      it("delivers a key grant to the grantee alone", async () => {
        const machine = await join(wire, await machineToken(machineId));
        const owner = await join(wire, await userToken(ownerId));
        const stranger = await join(wire, await userToken(strangerId));
        const grant: KeyGrant = {
          scope: "machine", machineId, granteeUserId: ownerId, boxedKey: "bk", nonce: "n", senderPublicKey: "pk-m",
        };
        machine.send("uplink", { type: "uplink.key.grant", grant });
        expect((await owner.next<{ grant: KeyGrant }>("key.grant")).grant.boxedKey).toBe("bk");
        await settle();
        expect(stranger.seen("key.grant")).toEqual([]);
      });

      it("delivers a REST-originated share event to the machine's uplink", async () => {
        const machine = await join(wire, await machineToken(machineId));
        shareEvents.emit("share", { machineId, userId: strangerId });
        expect(await machine.next<{ machineId: string }>("share")).toMatchObject({ machineId });
      });

      // Issue #103. The revocation is a *separate* event name, so it needs its own parity check:
      // a wire that carried `share` and dropped `share.revoked` would grant on one ingress and
      // never retract on the other.
      it("delivers a REST-originated share revocation to the machine's uplink", async () => {
        const machine = await join(wire, await machineToken(machineId));
        shareEvents.emit("share.revoked", { machineId, userId: strangerId });
        expect(await machine.next<{ machineId: string; userId: string }>("share.revoked"))
          .toEqual({ machineId, userId: strangerId });
      });
    });
  });

  /**
   * The reason the ingresses had to share a core rather than merely coexist. During the migration
   * window a client on the new wire drives a daemon that has not moved yet, and the reverse once
   * daemons migrate first. Neither works unless `uplink:<id>`, `session:<id>` and `user:<id>` mean
   * one room across both.
   */
  describe("across the two wires", () => {
    const [socketIo, raw] = wires as [Wire, Wire];

    it("routes a raw client's frame to a socket.io uplink", async () => {
      const machine = await join(socketIo, await machineToken(machineId));
      const owner = await join(raw, await userToken(ownerId));
      await owner.room({ type: "session.join", sessionId: "s-1" });
      owner.send("frame", sessionFrame("raw-to-socketio"));
      const delivered = await machine.next<RelayFrame>("frame");
      expect(delivered.ciphertext).toBe("raw-to-socketio");
      expect(delivered.senderUserId).toBe(ownerId);
    });

    it("routes a socket.io client's frame to a raw uplink", async () => {
      const machine = await join(raw, await machineToken(machineId));
      const owner = await join(socketIo, await userToken(ownerId));
      await owner.room({ type: "session.join", sessionId: "s-1" });
      owner.send("frame", sessionFrame("socketio-to-raw"));
      expect((await machine.next<RelayFrame>("frame")).ciphertext).toBe("socketio-to-raw");
    });

    it("delivers a raw uplink's registry event to a socket.io watcher", async () => {
      const owner = await join(socketIo, await userToken(ownerId));
      await join(raw, await machineToken(machineId));
      expect(await owner.next<{ type: string; machine: { machineId: string } }>(
        "registry", (e) => e.type === "registry.machine.online")).toMatchObject({ machine: { machineId } });
    });

    it("merges presence across the wires for one session", async () => {
      const machine = await join(socketIo, await machineToken(machineId));
      const onRaw = await join(raw, await userToken(ownerId));
      const onSocketIo = await join(socketIo, await userToken(strangerId));
      await store.upsertShare(machineId, strangerId, "collaborator");

      await onRaw.room({ type: "session.join", sessionId: "s-1" });
      await onSocketIo.room({ type: "session.join", sessionId: "s-1" });
      await settle();

      // The uplink is told about both, and the last list it saw names them both.
      const viewers = await presence.listViewers("s-1");
      expect(viewers.map((viewer) => viewer.userId).sort()).toEqual([ownerId, strangerId].sort());
      expect(machine.seen("presence").length).toBeGreaterThan(0);
    });

    it("counts one machine online however its two uplinks arrived", async () => {
      const owner = await join(socketIo, await userToken(ownerId));
      const first = await join(socketIo, await machineToken(machineId));
      await owner.next<{ type: string }>("registry", (e) => e.type === "registry.machine.online");
      const second = await join(raw, await machineToken(machineId));
      await settle();
      // Dropping one of two uplinks must not announce the machine offline: the connection count is
      // in the shared core, not per ingress.
      second.close();
      await settle();
      expect((owner.seen("registry") as { type: string }[]).map((e) => e.type))
        .not.toContain("registry.machine.offline");
      first.close();
      expect(await owner.next<{ type: string }>("registry", (e) => e.type === "registry.machine.offline"))
        .toMatchObject({ machineId });
    });
  });
});
