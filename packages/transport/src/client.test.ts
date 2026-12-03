import { describe, it, expect } from "vitest";
import type { DaemonEventMsg } from "@cadre/protocol";
import { TransportClient, type ClientSocket } from "./client.js";

// In-memory fake socket implementing the ClientSocket contract.
function fakeSocket() {
  const listeners: Record<string, ((ev: { data?: unknown }) => void)[]> = {};
  const sent: string[] = [];
  let closed = false;
  const socket: ClientSocket = {
    send(data) { sent.push(data); },
    close() { closed = true; emit("close", {}); },
    addEventListener(type, listener) { (listeners[type] ??= []).push(listener); },
  };
  function emit(type: string, ev: { data?: unknown }) {
    for (const l of listeners[type] ?? []) l(ev);
  }
  return { socket, sent, emit, isClosed: () => closed };
}

const EVENT: DaemonEventMsg = { type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-08T10:00:00Z", event: { kind: "assistant_text", data: { text: "hi" } } };

describe("TransportClient", () => {
  it("reports direct transport info", () => {
    const client = new TransportClient("ws://x", { socketFactory: () => fakeSocket().socket });
    expect(client.transportInfo()).toEqual({ mode: "direct" });
  });

  it("resolves connect() on open and encodes sent commands", async () => {
    const fake = fakeSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    const connected = client.connect();
    fake.emit("open", {});
    await connected;
    client.send({ type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1", mentions: [], queueWhenBusy: false, steer: false });
    expect(JSON.parse(fake.sent[0])).toEqual({ type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1", mentions: [], queueWhenBusy: false, steer: false });
  });

  it("rejects connect() when the socket errors before opening", async () => {
    const fake = fakeSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    const connected = client.connect();
    fake.emit("error", {});
    await expect(connected).rejects.toThrow("websocket connection error");
  });

  it("dispatches decoded daemon events to handlers and respects unsubscribe", async () => {
    const fake = fakeSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    const connected = client.connect();
    fake.emit("open", {});
    await connected;
    const got: DaemonEventMsg[] = [];
    const unsubscribe = client.onEvent((e) => got.push(e));
    fake.emit("message", { data: JSON.stringify(EVENT) });
    expect(got).toEqual([EVENT]);
    unsubscribe();
    fake.emit("message", { data: JSON.stringify(EVENT) });
    expect(got).toEqual([EVENT]); // no second delivery
  });

  it("ignores events from the socket replaced by a reconnect", async () => {
    const first = fakeSocket();
    const second = fakeSocket();
    const sockets = [first.socket, second.socket];
    const client = new TransportClient("ws://x", { socketFactory: () => sockets.shift()! });
    const received: DaemonEventMsg[] = [];
    const closed: unknown[] = [];
    client.onEvent((event) => received.push(event));
    client.onClose((info) => closed.push(info));

    const firstDial = client.connect();
    first.emit("open", {});
    await firstDial;
    first.emit("message", { data: new Blob([JSON.stringify(EVENT)]) });

    const secondDial = client.connect();
    second.emit("open", {});
    await secondDial;
    first.emit("message", { data: JSON.stringify(EVENT) });
    first.emit("error", {});
    first.emit("close", {});
    second.emit("message", { data: JSON.stringify(EVENT) });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(first.isClosed()).toBe(true);
    expect(received).toEqual([EVENT]);
    expect(closed).toEqual([]);
    await client.close();
  });

  it("rejects an opening connection when it is closed before open", async () => {
    const fake = fakeSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    const dial = expect(client.connect()).rejects.toThrow("the daemon connection closed");
    await client.close();
    await dial;
    fake.emit("open", {});
    expect(fake.sent).toEqual([]);
  });

  it("close() resolves immediately after connect() rejects (Node 22 refused-connection path)", async () => {
    // Simulates Node 22 on Windows: error fires, readyState stays 0 forever,
    // close event never fires. close() must resolve without hanging.
    const listeners: Record<string, ((ev: { data?: unknown }) => void)[]> = {};
    const brokenSocket: ClientSocket = {
      readyState: 0, // stays CONNECTING — close event never fires
      send() {},
      close() {
        // No close event — mirrors Node 22 refused-connection behavior.
      },
      addEventListener(type, listener) {
        (listeners[type] ??= []).push(listener);
      },
    };
    const client = new TransportClient("ws://x", { socketFactory: () => brokenSocket });
    const connectPromise = client.connect();
    // Fire error synchronously (connect() sets this.socket first, then registers listeners).
    for (const l of listeners["error"] ?? []) l({});
    await expect(connectPromise).rejects.toThrow("websocket connection error");
    const beforeClose = listeners["close"]?.length ?? 0;
    // close() must resolve immediately — not wait for a close event that will never fire.
    await client.close();
    // Short-circuited: it registered no close listener of its own to wait on. (connect() installs
    // one to catch a protocol-mismatch close code; that one is already there and is not a wait.)
    expect(listeners["close"]?.length ?? 0).toBe(beforeClose);
  }, 2000);

  it("close() resolves immediately when socket readyState is CLOSED (3)", async () => {
    // Covers the path where the socket is already CLOSED (readyState === 3).
    const listeners: Record<string, ((ev: { data?: unknown }) => void)[]> = {};
    const alreadyClosedSocket: ClientSocket = {
      readyState: 3,
      send() {},
      close() {},
      addEventListener(type, listener) {
        (listeners[type] ??= []).push(listener);
      },
    };
    const client = new TransportClient("ws://x", { socketFactory: () => alreadyClosedSocket });
    // Connect, emit open to succeed (readyState can be overridden on fake sockets).
    const connectPromise = client.connect();
    for (const l of listeners["open"] ?? []) l({});
    await connectPromise;
    const beforeClose = listeners["close"]?.length ?? 0;
    await client.close();
    expect(listeners["close"]?.length ?? 0).toBe(beforeClose);
  }, 2000);

  it("close() waits for the close event when socket is not yet CLOSED", async () => {
    const fake = fakeSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    const connected = client.connect();
    fake.emit("open", {});
    await connected;
    const closePromise = client.close();
    // close event fires automatically inside fakeSocket.close()
    await closePromise;
    expect(fake.isClosed()).toBe(true);
  });

  it("ignores malformed inbound frames", async () => {
    const fake = fakeSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    const connected = client.connect();
    fake.emit("open", {});
    await connected;
    const got: DaemonEventMsg[] = [];
    client.onEvent((e) => got.push(e));
    fake.emit("message", { data: "{garbage" });
    fake.emit("message", { data: JSON.stringify({ type: "nope" }) });
    expect(got).toEqual([]);
  });

  // A socket that never fires open *or* error — a firewall DROP, or a squatter that accepts TCP and
  // never upgrades — used to leave connect() pending forever, hanging the caller with nothing to
  // report.
  it("rejects when the socket never opens or errors", async () => {
    const fake = fakeSocket();
    const client = new TransportClient("ws://silent", {
      socketFactory: () => fake.socket,
      connectTimeoutMs: 20,
    });

    await expect(client.connect()).rejects.toThrow(/timed out after 20ms/);
    expect(fake.isClosed()).toBe(true);
  });

  it("does not reject a connection that opened before the deadline", async () => {
    const fake = fakeSocket();
    const client = new TransportClient("ws://x", {
      socketFactory: () => fake.socket,
      connectTimeoutMs: 30,
    });
    const connected = client.connect();
    fake.emit("open", {});
    await connected;

    // Outliving the deadline must not retroactively close a live socket.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fake.isClosed()).toBe(false);
  });
});

describe("TransportClient.close", () => {
  // close() starts a handshake the peer must finish. A peer that never replies used to leave this
  // promise pending forever and the peer holding a socket nobody would read again.
  it("settles and drops the connection when the peer never completes the handshake", async () => {
    const listeners: Record<string, ((ev: { data?: unknown }) => void)[]> = {};
    let terminated = false;
    const socket = {
      send() {},
      close() {}, // deliberately never emits "close"
      terminate() { terminated = true; },
      addEventListener(type: string, listener: (ev: { data?: unknown }) => void) {
        (listeners[type] ??= []).push(listener);
      },
      readyState: 1,
    };
    const client = new TransportClient("ws://stalled", { socketFactory: () => socket });
    const connected = client.connect();
    for (const l of listeners["open"] ?? []) l({});
    await connected;

    await client.close();

    expect(terminated).toBe(true);
  }, 10_000);

  it("resolves on the close event without terminating when the peer behaves", async () => {
    const fake = fakeSocket();
    let terminated = false;
    const socket = { ...fake.socket, terminate() { terminated = true; } };
    const client = new TransportClient("ws://x", { socketFactory: () => socket });
    const connected = client.connect();
    fake.emit("open", {});
    await connected;

    await client.close();

    expect(fake.isClosed()).toBe(true);
    expect(terminated).toBe(false);
  });
});

describe("TransportClient.send before the socket opens", () => {
  function connectingSocket() {
    const listeners: Record<string, ((ev: { data?: unknown }) => void)[]> = {};
    const sent: string[] = [];
    const socket = {
      readyState: 0, // CONNECTING
      send(data: string) {
        if (this.readyState !== 1) throw new Error("InvalidStateError: Still in CONNECTING state.");
        sent.push(data);
      },
      close() {},
      addEventListener(type: string, l: (ev: { data?: unknown }) => void) { (listeners[type] ??= []).push(l); },
    };
    const open = () => { socket.readyState = 1; for (const l of listeners["open"] ?? []) l({}); };
    const fail = () => { for (const l of listeners["error"] ?? []) l({}); };
    return { socket, sent, open, fail };
  }

  // The real symptom: a mount effect attached a session while the handshake was still in flight,
  // WebSocket.send threw InvalidStateError, the throw escaped the effect and React unmounted the
  // whole tree — a blank window.
  it("does not throw when a command is sent while still connecting", () => {
    const fake = connectingSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    void client.connect();

    expect(() => client.send({ type: "session.list" })).not.toThrow();
  });

  it("delivers the held commands, in order, once the socket opens", async () => {
    const fake = connectingSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    const connected = client.connect();

    client.send({ type: "client.hello", userId: "u-1", name: "U" });
    client.send({ type: "session.list" });
    expect(fake.sent).toEqual([]);

    fake.open();
    await connected;

    expect(fake.sent.map((raw) => JSON.parse(raw).type)).toEqual(["client.hello", "session.list"]);
  });

  /**
   * The ordering defect behind "the terminal sometimes does not open".
   *
   * A caller that sends `client.hello` after `connect()` resolves is **not** first on the wire: the
   * buffer is flushed inside the socket's own `open` listener, a microtask ahead of the caller's
   * continuation. So a command issued during the handshake - a click on "New terminal" while the app
   * was still connecting - reached the daemon on a connection with no identity, and the shell
   * authorizer refuses that permanently (`no-identity`). The handshake belongs to establishing the
   * connection, not to the first thing sent over it.
   */
  it("introduces the connection before releasing anything held during the handshake", async () => {
    const fake = connectingSocket();
    const client = new TransportClient("ws://x", {
      socketFactory: () => fake.socket,
      handshake: () => ({ type: "client.hello", userId: "u-1", name: "U" }),
    });
    const connected = client.connect();

    // The click that lands a few milliseconds early.
    client.send({ type: "shell.open" });
    fake.open();
    await connected;

    expect(fake.sent.map((raw) => JSON.parse(raw).type)).toEqual(["client.hello", "shell.open"]);
  });

  /**
   * Found by review, and older than the handshake: `settle()` cancels the connect deadline *before*
   * the flush, so a throwing first write left `connect()` pending with nothing able to settle it.
   */
  it("rejects the dial rather than hanging when the first write throws", async () => {
    const fake = connectingSocket();
    const client = new TransportClient("ws://x", {
      socketFactory: () => fake.socket,
      handshake: () => { throw new Error("no identity to introduce"); },
    });
    const connected = client.connect();

    fake.open();

    await expect(connected).rejects.toThrow("no identity to introduce");
  });

  it("sends no introduction when none was given", async () => {
    const fake = connectingSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    const connected = client.connect();

    client.send({ type: "session.list" });
    fake.open();
    await connected;

    expect(fake.sent.map((raw) => JSON.parse(raw).type)).toEqual(["session.list"]);
  });

  it("drops held commands when the connection fails rather than replaying them onto the next socket", async () => {
    const fake = connectingSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    const connected = client.connect();
    client.send({ type: "session.list" });

    fake.fail();
    await expect(connected).rejects.toThrow();
    fake.open();

    expect(fake.sent).toEqual([]);
  });

  /**
   * The defect this covers: a `SessionTransport` could not say that its socket had gone away.
   * The close listener existed only to synthesise a protocol-mismatch object and told nobody, so a
   * daemon that died left the app with a green dot, a live Disconnect button and a `send` that
   * dropped every command - including a permission decision - in silence.
   */
  describe("onClose", () => {
    it("reports a close the peer initiated, with the reason it gave", async () => {
      const fake = fakeSocket();
      const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
      const connected = client.connect();
      fake.emit("open", {});
      await connected;

      const closes: { code?: number; reason?: string }[] = [];
      client.onClose((info) => closes.push(info));
      fake.emit("close", { code: 1006, reason: "daemon exited" } as { data?: unknown });

      expect(closes).toEqual([{ code: 1006, reason: "daemon exited" }]);
    });

    it("says so even when the peer gave no reason", async () => {
      const fake = fakeSocket();
      const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
      const connected = client.connect();
      fake.emit("open", {});
      await connected;

      const closes: { reason?: string }[] = [];
      client.onClose((info) => closes.push(info));
      fake.emit("close", {});

      expect(closes).toHaveLength(1);
      expect(closes[0]!.reason).toBe("the daemon connection closed");
    });

    it("announces once, though a failing socket fires both error and close", async () => {
      const fake = fakeSocket();
      const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
      const connected = client.connect();
      fake.emit("open", {});
      await connected;

      let count = 0;
      client.onClose(() => { count += 1; });
      fake.emit("error", {});
      fake.emit("close", {});

      expect(count).toBe(1);
    });

    it("stays silent for a close this process asked for", async () => {
      // `close()` is already the answer. A transport that reported it too would make "the daemon
      // died" indistinguishable from "we hung up" - and the engine closes the *previous* transport
      // on every reconnect, so this is the difference between a swap and an outage.
      const fake = fakeSocket();
      const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
      const connected = client.connect();
      fake.emit("open", {});
      await connected;

      let count = 0;
      client.onClose(() => { count += 1; });
      await client.close();

      expect(count).toBe(0);
    });

    it("a handler that throws does not rob the others of the notification", async () => {
      const fake = fakeSocket();
      const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
      const connected = client.connect();
      fake.emit("open", {});
      await connected;

      const seen: string[] = [];
      client.onClose(() => { throw new Error("subscriber blew up"); });
      client.onClose(() => seen.push("second"));
      fake.emit("close", {});

      expect(seen).toEqual(["second"]);
    });

    it("unsubscribing stops the notification", async () => {
      const fake = fakeSocket();
      const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
      const connected = client.connect();
      fake.emit("open", {});
      await connected;

      let count = 0;
      const off = client.onClose(() => { count += 1; });
      off();
      fake.emit("close", {});

      expect(count).toBe(0);
    });
  });
});
