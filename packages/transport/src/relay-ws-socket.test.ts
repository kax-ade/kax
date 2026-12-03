/**
 * The raw-WebSocket client, against a relay stub that speaks `docs/relay-ws-protocol.md`.
 *
 * Everything here is a property socket.io used to provide and this client now has to provide
 * itself: correlated replies instead of ack callbacks, reconnect instead of `reconnection: true`,
 * a liveness probe instead of engine.io's ping, and a bounded queue instead of an unbounded one.
 * Each of those is tested against the *wire*, not against an injected fake, because the reason the
 * clients moved is that the wire changed.
 */
import { createServer, type Server as HttpServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_RELAY_SOCKET_MESSAGE_BYTES } from "@cadre/protocol";
import {
  createRelayWsSocket, relayWsUrl, HEARTBEAT_SESSION_ID, MAX_QUEUED_MESSAGES,
  type RelaySocket, type RelayWebSocketLike,
} from "./relay-ws-socket.js";
import { attachFakeRelay, type FakeRelay } from "./testing/fake-relay-ws.js";
import { RelayCredentialRefusedError } from "./credential-refusal.js";

describe("relayWsUrl", () => {
  it("derives the ws scheme and the versioned path from the relay origin", () => {
    expect(relayWsUrl("http://127.0.0.1:9000")).toBe("ws://127.0.0.1:9000/relay/v1");
    expect(relayWsUrl("https://relay.example")).toBe("wss://relay.example/relay/v1");
  });

  it("keeps a path prefix and never doubles the slash", () => {
    expect(relayWsUrl("https://example.test/cadre/")).toBe("wss://example.test/cadre/relay/v1");
  });

  it("drops a query string, because the credential never rides the URL", () => {
    expect(relayWsUrl("https://relay.example/?token=leak")).toBe("wss://relay.example/relay/v1");
  });
});

describe("createRelayWsSocket", () => {
  let httpServer: HttpServer;
  let relay: FakeRelay;
  let url: string;
  let tokens: string[];
  let logs: string[];
  let sockets: (RelaySocket & { readonly connected: boolean })[];

  const open = (options: Partial<Parameters<typeof createRelayWsSocket>[0]> = {}) => {
    const socket = createRelayWsSocket({
      relayUrl: url,
      getToken: async () => {
        const token = `tok-${tokens.length + 1}`;
        tokens.push(token);
        return token;
      },
      log: (line) => logs.push(line),
      retry: { baseMs: 5, maxMs: 20 },
      heartbeat: false,
      ...options,
    });
    sockets.push(socket);
    return socket;
  };

  const connected = async (options: Partial<Parameters<typeof createRelayWsSocket>[0]> = {}) => {
    const socket = open(options);
    await new Promise<void>((resolve) => socket.once("connect", (() => resolve()) as never));
    return socket;
  };

  beforeEach(async () => {
    tokens = [];
    logs = [];
    sockets = [];
    httpServer = createServer();
    relay = attachFakeRelay(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    url = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    for (const socket of sockets) socket.disconnect();
    await relay.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("presents the minted token in the hello and reports connected once ready arrives", async () => {
    const socket = await connected();

    expect(socket.connected).toBe(true);
    expect(relay.connections.at(-1)!.token).toBe("tok-1");
  });

  it("reports the exact rejected token before trying another connection", async () => {
    const rejected = vi.fn();
    await connected({ onUnauthorized: rejected });
    relay.connections.at(-1)!.close(4401, "unauthorized");
    await vi.waitFor(() => expect(relay.connections.at(-1)!.token).toBe("tok-2"));
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(rejected).toHaveBeenCalledWith("tok-1");
  });

  it("delivers a relay event under its envelope type", async () => {
    const socket = await connected();
    const seen: unknown[] = [];
    socket.on("registry", ((payload: unknown) => seen.push(payload)) as never);

    relay.connections.at(-1)!.emit("registry", { type: "registry.machine.offline", machineId: "m-1" });

    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toEqual({ type: "registry.machine.offline", machineId: "m-1" });
  });

  it("can remove a once callback from one event while keeping it on another", async () => {
    const socket = await connected();
    const seen: unknown[] = [];
    const callback = (payload: unknown) => { seen.push(payload); };
    socket.once("registry", callback);
    socket.once("signal", callback);
    socket.off("registry", callback);

    const dispatched = new Promise<void>((resolve) => socket.on("registry", (payload: unknown) => {
      if (payload === "done") resolve();
    }));
    const peer = relay.connections.at(-1)!;
    peer.emit("registry", "removed");
    peer.emit("signal", "first");
    peer.emit("signal", "second");
    peer.emit("registry", "done");
    await dispatched;

    expect(seen).toEqual(["first"]);
  });

  it("ignores a malformed message rather than closing the connection", async () => {
    const socket = await connected();
    const seen: unknown[] = [];
    socket.on("registry", ((payload: unknown) => seen.push(payload)) as never);

    const connection = relay.connections.at(-1)!;
    connection.sendRaw("not json at all");
    connection.sendRaw("[1,2,3]"); // an array counts as not an object (§2)
    connection.sendRaw(JSON.stringify({ id: "7", data: {} })); // no `type`
    connection.sendRaw(JSON.stringify({ type: "registry", id: "x".repeat(65), data: {} })); // id too long
    connection.emit("registry", { type: "registry.machine.offline", machineId: "m-1" });

    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(socket.connected).toBe(true);
  });

  /**
   * The heart of the migration. socket.io's ack callback was bound to its own emit by the library;
   * here nothing binds them but the `id`, and the relay's `room` handler is asynchronous — it reads
   * the store — so two joins issued together can be answered in either order.
   *
   * Answering them **backwards** is the point of this test: a client that resolved "the oldest
   * waiter" on whichever ack arrived first would pass every in-order test ever written and hand a
   * `machine.join` verdict to a `session.join` caller the moment the store was slower for one than
   * the other.
   */
  it("matches each ack to its own request even when the relay answers out of order", async () => {
    const pending: { request: { type: string; sessionId?: string }; ack: (result: { ok: boolean }) => void }[] = [];
    relay.on("connection", (connection) => {
      connection.on("room", (raw, ack) => pending.push({ request: raw as { type: string; sessionId?: string }, ack }));
    });
    const socket = await connected();

    const verdicts: Record<string, boolean> = {};
    socket.emit("room", { type: "session.join", sessionId: "first" }, ((r: { ok: boolean }) => { verdicts["first"] = r.ok; }) as never);
    socket.emit("room", { type: "session.join", sessionId: "second" }, ((r: { ok: boolean }) => { verdicts["second"] = r.ok; }) as never);
    await vi.waitFor(() => expect(pending).toHaveLength(2));

    // Backwards, and with different verdicts, so a mismatch cannot look like a match.
    pending[1]!.ack({ ok: false });
    pending[0]!.ack({ ok: true });

    await vi.waitFor(() => expect(Object.keys(verdicts)).toHaveLength(2));
    expect(verdicts).toEqual({ first: true, second: false });
  });

  it("drops an ack for a correlation id nothing is waiting on", async () => {
    relay.on("connection", (connection) => {
      connection.on("room", () => {
        // Answer a *different* id than the one that was asked, which is what a buggy relay or a
        // crossed connection looks like from here.
        connection.emit("ack", { ok: true });
      });
    });
    const socket = await connected();

    let answered = false;
    socket.emit("room", { type: "session.join", sessionId: "s-1" }, (() => { answered = true; }) as never);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(answered).toBe(false);
  });

  it("answers a request with no correlation id by not answering it", async () => {
    const seen: unknown[] = [];
    relay.on("connection", (connection) => {
      connection.on("room", (raw) => seen.push(raw));
    });
    const socket = await connected();

    socket.emit("room", { type: "session.leave", sessionId: "s-1" }); // no ack callback -> no id
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(socket.connected).toBe(true);
  });

  describe("reconnect", () => {
    it("redials after a transport drop and mints a fresh token for the new connection", async () => {
      const socket = await connected();
      const connects: number[] = [];
      socket.on("connect", (() => connects.push(Date.now())) as never);

      relay.connections.at(-1)!.drop();

      await vi.waitFor(() => expect(connects).toHaveLength(1), { timeout: 5_000 });
      expect(tokens).toHaveLength(2);
      expect(relay.connections.at(-1)!.token).toBe("tok-2");
      expect(socket.connected).toBe(true);
    });

    it("flushes emits that were made while it was down", async () => {
      const frames: unknown[] = [];
      relay.on("connection", (connection) => {
        connection.on("frame", (raw) => frames.push(raw));
      });
      const socket = await connected();
      const down = new Promise<void>((resolve) => socket.once("disconnect", (() => resolve()) as never));
      const reconnected = new Promise<void>((resolve) => socket.on("connect", (() => resolve()) as never));

      relay.connections.at(-1)!.drop();
      // Emitted once the socket *knows* it is down. Before that the write lands on a dying
      // transport and is lost, which is the same race socket.io had and is not what this asserts.
      await down;
      socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-1", nonce: "n", ciphertext: "c" });
      await reconnected;

      await vi.waitFor(() => expect(frames).toHaveLength(1), { timeout: 5_000 });
    });

    it("keeps the unsent queue suffix in order when the socket closes during flush", async () => {
      let attempts = 0;
      const frames: number[] = [];
      const socket = open({
        autoConnect: false,
        webSocketFactory: () => {
          const attempt = ++attempts;
          let readyState = 0;
          const peer = {
            get readyState() { return readyState; },
            onopen: null as RelayWebSocketLike["onopen"],
            onmessage: null as RelayWebSocketLike["onmessage"],
            onclose: null as RelayWebSocketLike["onclose"],
            onerror: null as RelayWebSocketLike["onerror"],
            send(data: string) {
              const envelope = JSON.parse(data);
              if (this.readyState !== 1 || envelope.type !== "frame") return;
              frames.push(envelope.data.seq);
              if (attempt === 1) {
                readyState = 2;
                queueMicrotask(() => this.onclose?.({ code: 1006, reason: "" }));
              }
            },
            close() { readyState = 3; },
          } satisfies RelayWebSocketLike;
          queueMicrotask(() => {
            readyState = 1;
            peer.onopen?.({});
            peer.onmessage?.({ data: JSON.stringify({ type: "ready", id: "h", data: { principal: { kind: "user", id: "u-1" } } }) });
          });
          return peer;
        },
      });
      for (const seq of [1, 2, 3]) socket.emit("frame", { seq });
      socket.connect();

      await vi.waitFor(() => expect(frames).toEqual([1, 2, 3]));
      expect(attempts).toBe(2);
    });

    /**
     * A request whose reply is being awaited when the connection dies is re-sent, not abandoned:
     * `RelayTransportClient.connect()` blocks on the `machine.join` ack, so an ack that can never
     * arrive is a client that never finishes connecting.
     */
    it("re-sends an un-acked request on the new connection", async () => {
      let answer: ((result: { ok: boolean }) => void) | undefined;
      let seen = 0;
      relay.on("connection", (connection) => {
        connection.on("room", (_raw, ack) => {
          seen += 1;
          if (seen === 1) return; // the first attempt dies before it is answered
          answer = ack;
        });
      });
      const socket = await connected();

      let verdict: { ok: boolean } | undefined;
      socket.emit("room", { type: "machine.join", machineId: "m-1" }, ((r: { ok: boolean }) => { verdict = r; }) as never);
      await vi.waitFor(() => expect(seen).toBe(1));
      relay.connections.at(-1)!.drop();

      await vi.waitFor(() => expect(seen).toBe(2), { timeout: 5_000 });
      answer!({ ok: true });
      await vi.waitFor(() => expect(verdict).toEqual({ ok: true }));
    });

    /**
     * An HTTP server whose upgrade nobody claims neither answers nor closes: the WebSocket stays in
     * CONNECTING and no `close` event ever arrives. Without a connect deadline the client sits there
     * forever — no error, no retry, no way for anything above it to tell. Found by this test, which
     * is why the deadline exists.
     */
    it("abandons an attempt that never reaches ready, and keeps trying", async () => {
      const socket = open({ connectTimeoutMs: 100 });
      await new Promise<void>((resolve) => socket.once("connect", (() => resolve()) as never));
      const errors: unknown[] = [];
      socket.on("connect_error", ((err: unknown) => errors.push(err)) as never);

      // Take the ingress away, leaving the listener up: every redial now hangs at the upgrade.
      await relay.close();

      // More than one attempt, i.e. the backoff keeps rescheduling rather than giving up after one.
      await vi.waitFor(() => expect(errors.length).toBeGreaterThan(1), { timeout: 5_000 });
      expect(socket.connected).toBe(false);
      expect(logs.some((line) => line.includes("abandoning this attempt"))).toBe(true);
    });

    /**
     * Rooms are per connection and a frame from a connection not in the room is dropped in
     * silence, so a queued frame that overtakes the re-join it needs is lost with no error
     * anywhere. socket.io drained its buffer *before* raising `connect`, i.e. it had this bug;
     * reproducing it for parity would have been the wrong kind of fidelity.
     */
    it("re-joins before it flushes, so a queued frame cannot overtake its own room", async () => {
      const order: string[] = [];
      relay.on("connection", (connection) => {
        connection.on("room", (_raw, ack) => { order.push("room"); ack({ ok: true }); });
        connection.on("frame", () => order.push("frame"));
      });
      const socket = await connected();
      // The call site's own re-join, exactly as `RelayTransportClient` registers it.
      socket.on("connect", (() => {
        socket.emit("room", { type: "session.join", sessionId: "s-1" }, (() => undefined) as never);
      }) as never);
      const down = new Promise<void>((resolve) => socket.once("disconnect", (() => resolve()) as never));

      relay.connections.at(-1)!.drop();
      await down;
      order.length = 0;
      socket.emit("frame", { type: "relay.frame", scope: "session", machineId: "m-1", sessionId: "s-1", nonce: "n", ciphertext: "c" });

      await vi.waitFor(() => expect(order).toContain("frame"), { timeout: 5_000 });
      expect(order.indexOf("room")).toBeLessThan(order.indexOf("frame"));
    });

    /**
     * `relayAuthenticate` is a bare `fetch` with no timeout of its own. A relay that accepts the
     * challenge and never answers it used to park the attempt forever: no socket, so no close, so
     * no retry — and `connecting` stayed true, which made every later `connect()` a no-op too.
     */
    it("abandons an attempt whose token never arrives", async () => {
      let calls = 0;
      const socket = createRelayWsSocket({
        relayUrl: url,
        getToken: () => { calls += 1; return new Promise<string>(() => undefined); },
        log: (line) => logs.push(line),
        retry: { baseMs: 5, maxMs: 20 },
        heartbeat: false,
        connectTimeoutMs: 80,
      });
      sockets.push(socket);
      const errors: unknown[] = [];
      socket.on("connect_error", ((err: unknown) => errors.push(err)) as never);

      await vi.waitFor(() => expect(calls).toBeGreaterThan(1), { timeout: 5_000 });
      expect(errors.length).toBeGreaterThan(0);
    });

    /**
     * #203 §F: a device revoked while this socket was down. The reconnect's token mint is refused
     * for good, so the socket stops, and says so with the typed error rather than a string.
     */
    it("stops redialling when a reconnect's token is refused for good, and emits the refusal", async () => {
      let calls = 0;
      const socket = createRelayWsSocket({
        relayUrl: url,
        getToken: async () => {
          calls += 1;
          throw new RelayCredentialRefusedError("device-revoked", url);
        },
        log: (line) => logs.push(line),
        retry: { baseMs: 5, maxMs: 20 },
        heartbeat: false,
      });
      sockets.push(socket);
      const errors: unknown[] = [];
      socket.on("connect_error", ((err: unknown) => errors.push(err)) as never);

      await vi.waitFor(() => expect(errors).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 150)); // many retry intervals
      expect(calls).toBe(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(RelayCredentialRefusedError);
    });

    /**
     * Second review: a connection that was *up* and is then refused on its reconnect is announced as
     * the eviction it is, or a session transport keeps a "connected" client whose socket never
     * returns. The disconnect comes before the typed error, so a subscriber reading both ends on it.
     */
    it("announces a refused reconnect of a live connection as a server disconnect", async () => {
      let refuse = false;
      const socket = await connected({
        getToken: async () => {
          if (refuse) throw new RelayCredentialRefusedError("device-revoked", url);
          tokens.push("tok");
          return "tok";
        },
      });
      const order: string[] = [];
      socket.on("disconnect", ((reason: string) => order.push(`disconnect:${reason}`)) as never);
      socket.on("connect_error", ((err: unknown) =>
        order.push(err instanceof RelayCredentialRefusedError ? "refused" : "connect_error")) as never);

      refuse = true;
      relay.connections.at(-1)!.drop();

      await vi.waitFor(() => expect(order).toContain("refused"));
      expect(order.slice(-2)).toEqual(["disconnect:io server disconnect", "refused"]);
    });

    it("does not redial a connection this process closed", async () => {
      const socket = await connected();
      const reasons: string[] = [];
      socket.on("disconnect", ((reason: string) => reasons.push(reason)) as never);

      socket.disconnect();
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(reasons).toEqual(["io client disconnect"]);
      expect(tokens).toHaveLength(1);
    });
  });

  /**
   * §4.3: `revoked` and `fenced` are terminal — the relay writes the event and then closes. On
   * socket.io that arrived as `"io server disconnect"`, the one reason `RelayTransportClient` tears
   * itself down on and the one socket.io would not retry. Nothing about a raw close frame says that
   * by itself, so the *event* is what marks the connection final.
   */
  describe("terminal events", () => {
    for (const event of ["revoked", "fenced"] as const) {
      it(`reports a close after ${event} as a server disconnect and stops redialling`, async () => {
        const socket = await connected();
        const reasons: string[] = [];
        const delivered: unknown[] = [];
        socket.on("disconnect", ((reason: string) => reasons.push(reason)) as never);
        socket.on(event, ((payload: unknown) => delivered.push(payload)) as never);

        const connection = relay.connections.at(-1)!;
        connection.emit(event, { type: event, machineId: "m-1" });
        await vi.waitFor(() => expect(delivered).toHaveLength(1));
        connection.close(1000, "revoked");

        await vi.waitFor(() => expect(reasons).toEqual(["io server disconnect"]), { timeout: 5_000 });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(tokens).toHaveLength(1); // no redial
      });
    }

    /**
     * §3.1 (issue #153): a `4403` is the one refusal identified by its close *code*, and it is
     * terminal. Without this the client redials a machine token it can never prove possession of,
     * forever — which is the trap the code exists to avoid, arrived at from the other side.
     */
    it("stops redialling a 4403, which no fresh token can fix", async () => {
      const socket = await connected();
      const reasons: string[] = [];
      socket.on("disconnect", ((reason: string) => reasons.push(reason)) as never);

      relay.connections.at(-1)!.close(4403, "proof of possession failed");

      await vi.waitFor(() => expect(reasons).toEqual(["io server disconnect"]), { timeout: 5_000 });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(tokens).toHaveLength(1); // no redial
    });

    /**
     * The companion, and the reason the relay spends a 1011 rather than reusing 4403 for its own
     * entropy failure: a *relay* fault must stay retryable, or one bad node takes every daemon
     * offline until somebody restarts them by hand.
     */
    it("still redials a 1011, which is the relay's fault and not this client's", async () => {
      await connected();

      relay.connections.at(-1)!.close(1011, "cannot pose a challenge");

      await vi.waitFor(() => expect(tokens).toHaveLength(2), { timeout: 5_000 });
    });

    it("still redials a close that no terminal event preceded", async () => {
      const socket = await connected();
      const reasons: string[] = [];
      socket.on("disconnect", ((reason: string) => reasons.push(reason)) as never);

      relay.connections.at(-1)!.close(1001, "going away");

      await vi.waitFor(() => expect(tokens).toHaveLength(2), { timeout: 5_000 });
      expect(reasons).toEqual(["transport close"]);
    });
  });

  describe("the size ceiling", () => {
    it("refuses to send a message over the ceiling instead of letting it close the connection", async () => {
      const frames: unknown[] = [];
      relay.on("connection", (connection) => {
        connection.on("frame", (raw) => frames.push(raw));
      });
      const socket = await connected();

      socket.emit("frame", { ciphertext: "x".repeat(MAX_RELAY_SOCKET_MESSAGE_BYTES) });
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(frames).toHaveLength(0);
      expect(logs.some((line) => line.includes("relay ceiling"))).toBe(true);
      expect(socket.connected).toBe(true); // and the connection carrying every other session lives
    });

    it("names 1009 when the relay closes for one, rather than reporting a generic drop", async () => {
      // A relay whose ceiling is far below this client's, so the guard above cannot pre-empt it.
      const small = createServer();
      const tight = attachFakeRelay(small, { maxPayload: 512 });
      await new Promise<void>((resolve) => small.listen(0, resolve));
      const tightUrl = `http://127.0.0.1:${(small.address() as { port: number }).port}`;
      try {
        const socket = open({ relayUrl: tightUrl });
        await new Promise<void>((resolve) => socket.once("connect", (() => resolve()) as never));
        const reasons: string[] = [];
        socket.on("disconnect", ((reason: string) => reasons.push(reason)) as never);

        socket.emit("frame", { ciphertext: "x".repeat(2048) });

        await vi.waitFor(() => expect(reasons).toContain("message too large"), { timeout: 5_000 });
        expect(logs.some((line) => line.includes("1009"))).toBe(true);
        // And it is an outage to recover from, not a reason to stop.
        await vi.waitFor(() => expect(tokens.length).toBeGreaterThan(1), { timeout: 5_000 });
      } finally {
        await tight.close();
        await new Promise<void>((resolve) => small.close(() => resolve()));
      }
    });

    /**
     * `WebSocket.send` only *throws* while CONNECTING. In CLOSING or CLOSED it adds to
     * `bufferedAmount` and returns normally, so a message written between the transport starting to
     * close and `onclose` arriving looks sent and is discarded — and that window is where a
     * reconnecting client spends most of its failures.
     */
    it("queues a message written while the transport is closing rather than losing it", async () => {
      const sent: string[] = [];
      let socketRef: { readyState: number; onopen: ((e: unknown) => void) | null; onmessage: ((e: { data: unknown }) => void) | null } | undefined;
      const stub = (): RelayWebSocketLike => {
        const instance = {
          readyState: 0,
          onopen: null as ((e: unknown) => void) | null,
          onmessage: null as ((e: { data: unknown }) => void) | null,
          onclose: null as ((e: { code: number; reason: string }) => void) | null,
          onerror: null as ((e: unknown) => void) | null,
          send: (data: string) => { sent.push(data); },
          close: () => undefined,
        };
        socketRef = instance;
        queueMicrotask(() => {
          instance.readyState = 1;
          instance.onopen?.({});
          instance.onmessage?.({ data: JSON.stringify({ type: "ready", id: "h", data: { principal: { kind: "user", id: "u-1" } } }) });
        });
        return instance as RelayWebSocketLike;
      };
      const socket = open({ webSocketFactory: stub });
      await new Promise<void>((resolve) => socket.once("connect", (() => resolve()) as never));
      sent.length = 0;

      // CLOSING: the peer sent a close frame and `onclose` has not run yet.
      socketRef!.readyState = 2;
      socket.emit("frame", { seq: 1 });

      expect(sent).toEqual([]); // not written to a socket that would swallow it...
      socketRef!.readyState = 1;
      // ...and still there to be delivered once a connection exists again.
      socketRef!.onmessage?.({ data: JSON.stringify({ type: "ready", id: "h", data: { principal: { kind: "user", id: "u-1" } } }) });
      expect(sent).toEqual([]); // a duplicate `ready` is not a second connection
    });

    it("caps the queue it holds while disconnected instead of growing without bound", async () => {
      const socket = await connected();
      const down = new Promise<void>((resolve) => socket.once("disconnect", (() => resolve()) as never));
      relay.connections.at(-1)!.drop();
      await down;
      // Queued while down. socket.io buffered these without limit; here the oldest are dropped.
      for (let index = 0; index < MAX_QUEUED_MESSAGES + 5; index += 1) {
        socket.emit("frame", { seq: index });
      }

      expect(logs.some((line) => line.includes("dropped"))).toBe(true);
    });
  });

  /**
   * The protocol defines no heartbeat and neither relay applies a read deadline, so a half-open
   * connection is invisible to a client that only reads. socket.io's engine.io ping covered that;
   * this is what covers it now.
   */
  describe("liveness", () => {
    it("probes with a correlated room request the relay answers", async () => {
      const probes: unknown[] = [];
      relay.on("connection", (connection) => {
        connection.on("room", (raw, ack) => { probes.push(raw); ack({ ok: true }); });
      });
      const socket = await connected({ heartbeat: { intervalMs: 30, timeoutMs: 200 } });

      await vi.waitFor(() => expect(probes.length).toBeGreaterThan(0), { timeout: 3_000 });
      expect(probes[0]).toEqual({ type: "session.leave", sessionId: HEARTBEAT_SESSION_ID });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(socket.connected).toBe(true); // an answered probe changes nothing
    });

    it("severs and redials a connection that stops answering", async () => {
      relay.on("connection", (connection) => {
        connection.on("room", () => undefined); // received, never answered: a half-open peer
      });
      const socket = await connected({ heartbeat: { intervalMs: 20, timeoutMs: 60 } });

      await vi.waitFor(() => expect(tokens.length).toBeGreaterThan(1), { timeout: 5_000 });
      expect(logs.some((line) => line.includes("liveness probe"))).toBe(true);
      void socket;
    });

    it("replays a room request but withdraws the heartbeat from the closed socket", async () => {
      const replayed: unknown[] = [];
      const join = { type: "machine.join", machineId: "m-1" };
      const probe = { type: "session.leave", sessionId: HEARTBEAT_SESSION_ID };
      relay.on("connection", (connection) => {
        connection.on("room", (payload, ack) => {
          replayed.push(payload);
          if (connection.token === "tok-1") {
            if (replayed.length === 2) connection.drop();
          } else {
            ack({ ok: true });
          }
        });
      });
      const socket = await connected();
      const ack = vi.fn();
      socket.emit("room", join, ack);
      socket.resume?.(2_000);

      const synced = { ...join, machineId: "m-2" };
      await vi.waitFor(() => expect(ack).toHaveBeenCalledWith({ ok: true }));
      await new Promise<void>((resolve) => socket.emit("room", synced, () => resolve()));
      expect(replayed).toEqual([join, probe, join, synced]);
    });
  });

  /**
   * `resume()`: a phone back from the background must not wait out the heartbeat. Every case runs
   * with a heartbeat and a backoff measured in minutes, so anything that happens inside the test's
   * few seconds happened because `resume` made it happen.
   */
  describe("resume", () => {
    const slow = { heartbeat: { intervalMs: 600_000, timeoutMs: 600_000 }, retry: { baseMs: 600_000, maxMs: 600_000 } };

    it("severs a ready connection whose probe goes unanswered within the short deadline", async () => {
      relay.on("connection", (connection) => {
        connection.on("room", () => undefined); // a socket the OS killed while the page was asleep
      });
      const socket = await connected({ ...slow, retry: { baseMs: 5, maxMs: 20 } });

      socket.resume?.(50);

      await vi.waitFor(() => expect(tokens.length).toBe(2), { timeout: 3_000 });
      expect(logs.some((line) => line.includes("no answer to the liveness probe in 50ms"))).toBe(true);
    });

    it("probes a ready connection and leaves it alone when it answers", async () => {
      let probes = 0;
      relay.on("connection", (connection) => {
        connection.on("room", (_raw, ack) => { probes += 1; ack({ ok: true }); });
      });
      const socket = await connected(slow);

      socket.resume?.(100);

      // It did ask - the heartbeat would not have for ten minutes - and the answer kept it.
      await vi.waitFor(() => expect(probes).toBe(1));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(socket.connected).toBe(true);
      expect(tokens).toHaveLength(1);
    });

    it("dials at once instead of waiting out the backoff", async () => {
      let first = true;
      relay.on("connection", (connection) => {
        if (first) {
          first = false;
          setTimeout(() => connection.close(1001, "going away"), 10);
        }
      });
      const socket = await connected(slow);
      await vi.waitFor(() => expect(socket.connected).toBe(false), { timeout: 3_000 });
      expect(tokens).toHaveLength(1); // the retry is now minutes away

      socket.resume?.();

      await vi.waitFor(() => expect(socket.connected).toBe(true), { timeout: 3_000 });
      expect(tokens).toHaveLength(2);
    });

    it("abandons an attempt that was stuck when the page went to sleep and dials again", async () => {
      let calls = 0;
      const socket = open({
        ...slow,
        getToken: async () => {
          calls += 1;
          if (calls === 1) return new Promise<string>(() => undefined); // never answers
          return "tok-fresh";
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(socket.connected).toBe(false);

      socket.resume?.();

      await vi.waitFor(() => expect(socket.connected).toBe(true), { timeout: 3_000 });
      expect(calls).toBe(2);
    });

    it("does not reopen a connection the caller closed", async () => {
      const socket = await connected(slow);
      socket.disconnect();

      socket.resume?.();
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(socket.connected).toBe(false);
      expect(tokens).toHaveLength(1);
    });
  });
});
