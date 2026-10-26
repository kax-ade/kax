import { describe, expect, it } from "vitest";
import { DAEMON_INFO_REDACTED, type DaemonEventMsg } from "@cadre/protocol";
import { TransportClient, type ClientSocket } from "./client.js";
import {
  IDENTITY_TRANSCRIPT_PREFIX, identityProof, identityProofMatches, identityTranscript, loopbackPort, newChallengeNonce,
} from "./identity.js";
import { base64Decode } from "./binary-frame.js";

const TOKEN = "test-token-0995";
const URL = "ws://127.0.0.1:7878";
const BOOT_NONCE = "boot-nonce-of-the-locked-daemon";

describe("the daemon identity transcript and proof (#995 §1)", () => {
  /** The vector `crates/cadre-transport/src/identity.rs` pins too, computed with Python's `hmac`. */
  it("matches the vector the Rust side pins", async () => {
    const nonce = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
    expect(IDENTITY_TRANSCRIPT_PREFIX).toBe("cadre-daemon-identity:v1:");
    expect(identityTranscript(7878, nonce)).toBe(`cadre-daemon-identity:v1:7878:${nonce}`);
    expect(await identityProof(TOKEN, 7878, nonce)).toBe("ZsTE6DW1oXcjXaBkSE1mVgoVCH2Qu3yAveM44bRwPuE=");
  });

  it("binds the token, the port and the nonce", async () => {
    const proof = await identityProof("t", 7878, "n");
    expect(await identityProofMatches("t", 7878, "n", proof)).toBe(true);
    expect(await identityProofMatches("u", 7878, "n", proof)).toBe(false);
    expect(await identityProofMatches("t", 7879, "n", proof)).toBe(false);
    expect(await identityProofMatches("t", 7878, "m", proof)).toBe(false);
    expect(await identityProofMatches("t", 7878, "n", "not base64!")).toBe(false);
    expect(await identityProofMatches("t", 7878, "n", "")).toBe(false);
  });

  it("mints a fresh 32-byte nonce each time", () => {
    const a = newChallengeNonce();
    expect(a).not.toBe(newChallengeNonce());
    expect(base64Decode(a)?.length).toBe(32);
  });

  it("finds a loopback port only in a ws://127.0.0.1:<port> URL", () => {
    expect(loopbackPort("ws://127.0.0.1:7878")).toBe(7878);
    expect(loopbackPort("WS://127.0.0.1:7878/x")).toBe(7878);
    for (const url of [
      "ws://localhost:7878", "ws://[::1]:7878", "wss://127.0.0.1:7878", "ws://127.0.0.1", "ws://127.0.0.1:0",
      "ws://u@127.0.0.1:7878", "ws://127.0.0.10:7878", "ws://127.0.0.1:70000",
    ]) expect(loopbackPort(url), url).toBeUndefined();
  });
});

type Frame = { type: string; [key: string]: unknown };

/**
 * A fake listener on `URL` that answers the way `answer` says. `sent` is every frame the client
 * wrote, so a test can assert the token never reached a listener that did not prove itself.
 */
function fakeListener(answer: (frame: Frame, reply: (event: DaemonEventMsg) => void) => void | Promise<void>) {
  const listeners: Record<string, ((ev: { data?: unknown; code?: number; reason?: string }) => void)[]> = {};
  const sent: Frame[] = [];
  let closed = false;
  // Answered strictly in order, as the daemon answers frames: a reply computed asynchronously (an
  // HMAC) must not be overtaken by the next frame's.
  let answering: Promise<void> = Promise.resolve();
  const emit = (type: string, ev: { data?: unknown; code?: number }) => {
    for (const l of listeners[type] ?? []) l(ev);
  };
  const reply = (event: DaemonEventMsg) => queueMicrotask(() => emit("message", { data: JSON.stringify(event) }));
  const socket: ClientSocket = {
    send(data) {
      const frame = JSON.parse(data) as Frame;
      sent.push(frame);
      answering = answering.then(() => answer(frame, reply));
    },
    close() { if (!closed) { closed = true; emit("close", {}); } },
    addEventListener(type, listener) { (listeners[type] ??= []).push(listener); },
  };
  return { socket, sent, emit, isClosed: () => closed };
}

/** A schema-valid pre-auth `daemon.info.result` reporting `nonce` (and redacted paths with it). */
const info = (nonce: string): DaemonEventMsg => {
  const path = (real: string) => (nonce === DAEMON_INFO_REDACTED ? DAEMON_INFO_REDACTED : real);
  return {
    type: "daemon.info.result", pid: 1, port: 7878, url: URL, stateDir: path("/state"), logFile: path("/state/log"), nonce,
    cadreVersion: "0.0.0", protocolVersion: "0.1.1", nodeVersion: "none", startedBy: "cli",
    startedAt: "2026-10-26T00:00:00Z", capabilities: [], bindings: [],
  };
};

/** A current daemon holding `key`: answers the challenge, then a redacted pre-auth info. */
function currentDaemon(key: string, port = 7878) {
  return async (frame: Frame, reply: (event: DaemonEventMsg) => void) => {
    if (frame.type === "daemon.challenge") {
      const nonce = frame.nonce as string;
      reply({ type: "daemon.challenge.result", nonce, proof: await identityProof(key, port, nonce) });
    }
    if (frame.type === "daemon.info") reply(info(DAEMON_INFO_REDACTED));
  };
}

/** A daemon that predates #995: drops the challenge, and reports its boot nonce before auth. */
function olderDaemon(bootNonce: string) {
  return (frame: Frame, reply: (event: DaemonEventMsg) => void) => {
    if (frame.type === "daemon.info") reply(info(bootNonce));
  };
}

const hello = () => ({ type: "client.hello" as const, userId: "u-1", name: "U", token: TOKEN });
const tokenSent = (sent: Frame[]) => sent.some((f) => JSON.stringify(f).includes(TOKEN));

function dial(listener: ReturnType<typeof fakeListener>, options: { bootNonce?: string; url?: string; identityTimeoutMs?: number; handshake?: () => Frame } = {}) {
  const client = new TransportClient(options.url ?? URL, {
    socketFactory: () => listener.socket,
    handshake: (options.handshake ?? hello) as () => never,
    bootNonce: () => options.bootNonce,
    ...(options.identityTimeoutMs === undefined ? {} : { identityTimeoutMs: options.identityTimeoutMs }),
  });
  const connected = client.connect();
  listener.emit("open", {});
  return { client, connected };
}

describe("TransportClient sends the loopback token only to a daemon that proved itself (#995 §1)", () => {
  it("challenges first, then sends the hello and everything held, in that order", async () => {
    const listener = fakeListener(currentDaemon(TOKEN));
    const { client, connected } = dial(listener);
    const seen: DaemonEventMsg[] = [];
    client.onEvent((e) => seen.push(e));
    // Sent while the check is in flight: held, and released behind the hello.
    client.send({ type: "session.list" });
    expect(listener.sent.map((f) => f.type)).toEqual(["daemon.challenge", "daemon.info"]);
    await connected;
    expect(listener.sent.map((f) => f.type)).toEqual(["daemon.challenge", "daemon.info", "client.hello", "session.list"]);
    expect(listener.sent[2]).toMatchObject({ token: TOKEN });
    // The check's own answers - the redacted pre-auth info among them - are not shown to subscribers.
    expect(seen).toEqual([]);
  });

  it("refuses a listener whose proof is wrong, and never writes the token", async () => {
    const listener = fakeListener(currentDaemon("some-other-token"));
    const { connected } = dial(listener, { bootNonce: BOOT_NONCE });
    await expect(connected).rejects.toThrow(/could not prove it is the CADRE daemon/);
    expect(tokenSent(listener.sent)).toBe(false);
    expect(listener.isClosed()).toBe(true);
  });

  it("refuses a proof made for another port (a relayed answer)", async () => {
    const listener = fakeListener(currentDaemon(TOKEN, 7879));
    const { connected } = dial(listener);
    await expect(connected).rejects.toThrow(/could not prove/);
    expect(tokenSent(listener.sent)).toBe(false);
  });

  it("does not let a wrong proof fall through to the legacy nonce path", async () => {
    const listener = fakeListener(async (frame, reply) => {
      if (frame.type === "daemon.challenge") reply({ type: "daemon.challenge.result", nonce: frame.nonce as string, proof: "AAAA" });
      if (frame.type === "daemon.info") reply(info(BOOT_NONCE));
    });
    const { connected } = dial(listener, { bootNonce: BOOT_NONCE });
    await expect(connected).rejects.toThrow(/could not prove/);
    expect(tokenSent(listener.sent)).toBe(false);
  });

  it("refuses a listener that answers nothing in time", async () => {
    const listener = fakeListener(() => {});
    const { connected } = dial(listener, { identityTimeoutMs: 20 });
    await expect(connected).rejects.toThrow(/did not answer the daemon identity challenge/);
    expect(tokenSent(listener.sent)).toBe(false);
  });

  it("fails at once when the listener hangs up mid-check", async () => {
    const listener = fakeListener((frame) => { if (frame.type === "daemon.info") queueMicrotask(() => listener.socket.close()); });
    const { connected } = dial(listener, { identityTimeoutMs: 60_000 });
    await expect(connected).rejects.toThrow(/could not prove/);
    expect(tokenSent(listener.sent)).toBe(false);
  });

  it("never sends a token to a URL that is not ws://127.0.0.1:<port>", async () => {
    const listener = fakeListener(currentDaemon(TOKEN));
    const { connected } = dial(listener, { url: "ws://localhost:7878" });
    await expect(connected).rejects.toThrow(/is not a ws:\/\/127\.0\.0\.1:<port> daemon address/);
    expect(tokenSent(listener.sent)).toBe(false);
  });

  describe("an older daemon, which cannot answer the challenge (compatibility window)", () => {
    it("is trusted when its pre-auth daemon.info reports the boot nonce daemon.lock records", async () => {
      const listener = fakeListener(olderDaemon(BOOT_NONCE));
      const { connected } = dial(listener, { bootNonce: BOOT_NONCE });
      await connected;
      expect(listener.sent.at(-1)).toMatchObject({ type: "client.hello", token: TOKEN });
    });

    it("is refused when the nonce differs, is redacted, or the client holds none", async () => {
      for (const [reported, held] of [["another-nonce", BOOT_NONCE], [DAEMON_INFO_REDACTED, DAEMON_INFO_REDACTED], [BOOT_NONCE, undefined]] as const) {
        const listener = fakeListener(olderDaemon(reported));
        const { connected } = dial(listener, held === undefined ? {} : { bootNonce: held });
        await expect(connected, `${reported} / ${held}`).rejects.toThrow(/could not prove/);
        expect(tokenSent(listener.sent)).toBe(false);
      }
    });
  });

  // Review of #995: the token is guarded wherever it is written, not only in the dial's handshake.
  describe("a token-bearing hello that does not ride the handshake", () => {
    const tokenless = () => ({ type: "client.hello" as const, userId: "u-1", name: "U" });

    it("is challenged when sent after a tokenless dial, and an impostor never sees the token", async () => {
      const listener = fakeListener(currentDaemon("some-other-token"));
      const { client, connected } = dial(listener, { handshake: tokenless });
      await connected;
      client.send(hello());
      await new Promise((r) => setTimeout(r, 20));
      expect(listener.sent.map((f) => f.type)).toEqual(["client.hello", "daemon.challenge", "daemon.info"]);
      expect(tokenSent(listener.sent)).toBe(false);
      expect(listener.isClosed()).toBe(true);
    });

    it("reaches a daemon that proves itself, behind the challenge", async () => {
      const listener = fakeListener(currentDaemon(TOKEN));
      const { client, connected } = dial(listener, { handshake: tokenless });
      await connected;
      client.send(hello());
      await new Promise((r) => setTimeout(r, 20));
      expect(listener.sent.map((f) => f.type)).toEqual(["client.hello", "daemon.challenge", "daemon.info", "client.hello"]);
      expect(listener.sent.at(-1)).toMatchObject({ token: TOKEN });
    });

    it("is challenged when it was queued while the socket was connecting", async () => {
      const listener = fakeListener(currentDaemon("some-other-token"));
      const socket = listener.socket as ClientSocket & { readyState?: number };
      socket.readyState = 0;
      const client = new TransportClient(URL, { socketFactory: () => socket, handshake: tokenless as () => never });
      const connected = client.connect();
      client.send(hello());
      socket.readyState = 1;
      listener.emit("open", {});
      await expect(connected).rejects.toThrow(/could not prove/);
      expect(tokenSent(listener.sent)).toBe(false);
    });

    it("goes straight out on a socket that already proved itself (a rename)", async () => {
      const listener = fakeListener(currentDaemon(TOKEN));
      const { client, connected } = dial(listener);
      await connected;
      client.send({ ...hello(), name: "Renamed" });
      expect(listener.sent.map((f) => f.type)).toEqual(["daemon.challenge", "daemon.info", "client.hello", "client.hello"]);
    });
  });

  it("sends no binary payload while the listener is still proving itself", async () => {
    const listener = fakeListener(currentDaemon(TOKEN));
    const { client, connected } = dial(listener);
    const header = { type: "binary.frame.header" } as never;
    expect(client.sendBinary(header, new Uint8Array([1]))).toBe(false);
    await connected;
  });

  it("dials as before when the hello carries no token: no challenge, the hello goes first", async () => {
    const listener = fakeListener(() => {});
    const { connected } = dial(listener, { handshake: () => ({ type: "client.hello", userId: "u-1", name: "U" }) });
    await connected;
    expect(listener.sent.map((f) => f.type)).toEqual(["client.hello"]);
  });
});
