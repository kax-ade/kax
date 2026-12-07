import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  b64, boxSeal, convertPublicKey, convertSecretKey,
  generateSigningKeyPair, generateSymmetricKey, secretboxOpen, secretboxSeal,
} from "@cadre/crypto";
import {
  MAX_RELAY_FRAME_BYTES,
  type BinaryFrameHeaderMsg, type ClientCommandMsg, type DaemonEventMsg, type KeyGrant,
} from "@cadre/protocol";
import { fromBinaryEnvelope } from "./binary-frame.js";
import { RelayCredentialRefusedError, RelayCredentials, RelayTransportClient, relayAuthenticate } from "./relay-client.js";
import { MultiMachineTransport } from "./multi-machine.js";
import { createRelayWsSocket, type RelaySocket } from "./relay-ws-socket.js";
import { attachFakeRelay, type FakeRelay, type FakeRelayConnection } from "./testing/fake-relay-ws.js";
import {
  BinaryChunkReassembler, TRANSPORT_CHUNK, chunkBinaryFrame, chunkTextFrame, exceedsMessageLimit,
  textFromFrame,
} from "./webrtc/chunking.js";
import type { RtcDataPeer } from "./webrtc/types.js";

const MACHINE_ID = "m-1";

type ControllablePeer = RtcDataPeer & {
  sent: string[];
  opts: unknown;
  fireOffer: () => void;
  fireOpen: () => void;
  fireClose: () => void;
  fireState: (state: string) => void;
  fireMessage: (data: string) => void;
};

describe("RelayTransportClient", () => {
  const machineKp = generateSigningKeyPair();
  const userKp = generateSigningKeyPair();
  let httpServer: ReturnType<typeof createServer>;
  let relay: FakeRelay;
  let port: number;
  let machineKey: string;
  let sessionKey: string;
  let uplink: { frames: unknown[]; joins: unknown[]; signals: unknown[] };
  let serverSockets: FakeRelayConnection[];
  let grants: KeyGrant[];
  let keysFetches: number;
  let keysStatus: number;
  /** What `GET /machines/{id}/relay-key` names (issue #980); undefined answers 404. */
  let relayKeyValue: string | undefined;
  /** The status `/relay-key` answers; 404 by default (a relay too old for the route). */
  let relayKeyStatus: number;
  let client: RelayTransportClient;

  const grantFor = (scope: "machine" | "session", key: string, sessionId?: string): KeyGrant => {
    const sealed = boxSeal(key, convertPublicKey(userKp.publicKey)!, convertSecretKey(machineKp.secretKey));
    return {
      scope, machineId: MACHINE_ID, sessionId, granteeUserId: "u-1",
      boxedKey: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: machineKp.publicKey,
    };
  };

  const fetchImpl = vi.fn(async (url: string) => {
    if (url.endsWith("/auth/challenge")) return { ok: true, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
    if (url.endsWith("/auth/verify")) {
      const expires = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300 }));
      return { ok: true, json: async () => ({ token: `header.${expires}.signature`, principal: { kind: "user", id: "u-1" } }) };
    }
    if (url.endsWith(`/machines/${MACHINE_ID}/keys`)) {
      keysFetches += 1;
      // `keysStatus` is what the relay answers with; the default 200 leaves every other test alone.
      if (keysStatus !== 200) return { ok: false, status: keysStatus, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => grants };
    }
    if (url.endsWith(`/machines/${MACHINE_ID}/relay-key`)) {
      if (relayKeyStatus !== 200) return { ok: false, status: relayKeyStatus, json: async () => ({}) };
      if (relayKeyValue === undefined) return { ok: true, status: 200, json: async () => ({ held: false }) };
      return { ok: true, status: 200, json: async () => ({ held: true, publicKey: relayKeyValue, deviceId: "relay:x", workspaceId: "w-1" }) };
    }
    if (url.endsWith("/ice-servers")) return { ok: true, json: async () => ({ iceServers: [{ urls: ["stun:s:3478"] }], ttlSeconds: 3600 }) };
    throw new Error(`unexpected fetch ${url}`);
  });

  function makeControllablePeer(): ControllablePeer {
    const cbs: { desc?: (sdp: string, type: "offer" | "answer") => void; open?: () => void; close?: () => void; msg?: (data: string) => void; state?: (state: string) => void } = {};
    const peer: ControllablePeer = {
      sent: [] as string[],
      opts: undefined as unknown,
      start: async () => undefined,
      acceptRemoteDescription: async () => undefined,
      addRemoteCandidate: () => undefined,
      onLocalDescription: (cb: (sdp: string, type: "offer" | "answer") => void) => { cbs.desc = cb; },
      onLocalCandidate: () => undefined,
      onChannelOpen: (cb: () => void) => { cbs.open = cb; },
      onChannelClose: (cb: () => void) => { cbs.close = cb; },
      onMessage: (cb: (data: string) => void) => { cbs.msg = cb; },
      onStateChange: (cb) => { cbs.state = cb; },
      selectedCandidatePair: () => undefined,
      send: (data: string) => { peer.sent.push(data); },
      close: () => undefined,
      fireOffer: () => cbs.desc?.("v=0-offer", "offer"),
      fireOpen: () => cbs.open?.(),
      fireClose: () => cbs.close?.(),
      fireState: (state) => cbs.state?.(state),
      fireMessage: (data: string) => cbs.msg?.(data),
    };
    return peer;
  }

  beforeEach(async () => {
    machineKey = generateSymmetricKey();
    sessionKey = generateSymmetricKey();
    grants = [grantFor("machine", machineKey), grantFor("session", sessionKey, "s-1")];
    keysFetches = 0;
    keysStatus = 200;
    relayKeyValue = undefined;
    relayKeyStatus = 404;
    uplink = { frames: [], joins: [], signals: [] };
    httpServer = createServer();
    // A relay stub speaking `docs/relay-ws-protocol.md`, not socket.io: a client migrated to
    // another wire and still tested against the old one proves nothing about the wire it ships on.
    relay = attachFakeRelay(httpServer);
    serverSockets = relay.connections;
    relay.on("connection", (socket) => {
      socket.on("frame", (frame) => uplink.frames.push(frame));
      socket.on("signal", (msg) => uplink.signals.push(msg));
      socket.on("room", (raw, ack) => {
        const request = raw as { type: string; sessionId?: string };
        // The liveness probe leaves a session nobody joined (see HEARTBEAT_SESSION_ID); it is
        // traffic this suite's assertions must not count.
        if (request.type === "session.leave" && request.sessionId === "cadre.keepalive") {
          ack({ ok: true });
          return;
        }
        uplink.joins.push(request);
        ack({ ok: request.type !== "session.join" || request.sessionId !== "denied" });
      });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    port = (httpServer.address() as { port: number }).port;
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
  });

  afterEach(async () => {
    await client.close();
    await relay.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("reports relay transport info while the data path is closed and reflects relay-only mode", () => {
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      relayOnly: true,
    });

    expect(client.transportInfo()).toEqual({ mode: "relay", relayOnly: true });
  });

  it("reports p2p transport info when the data path is open", async () => {
    const peer = makeControllablePeer();
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      peerFactory: () => peer as unknown as RtcDataPeer,
      relayOnly: true,
    });
    await client.connect();
    peer.fireOpen();
    await vi.waitFor(() => expect(client.dataPathOpen).toBe(true));

    expect(client.transportInfo()).toEqual({ mode: "p2p", relayOnly: true });
  });

  it("connects: auth, machine.join, grant fetch + unbox; sends encrypted machine-scope commands", async () => {
    await client.connect();
    expect(uplink.joins[0]).toEqual({ type: "machine.join", machineId: MACHINE_ID });
    expect(keysFetches).toBe(1);
    client.send({ type: "session.list" });
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
    const frame = uplink.frames[0] as { scope: string; nonce: string; ciphertext: string };
    expect(frame.scope).toBe("machine");
    expect(JSON.stringify(frame)).not.toContain("session.list");
    expect(JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, machineKey)!)).toEqual({ type: "session.list" });
  });

  it("reuses one account authentication across concurrent and later machine dials", async () => {
    const relayUrl = `http://127.0.0.1:${port}`;
    const token = `header.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300 }))}.signature`;
    const verify = vi.fn(async () => Response.json({ token }));
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith("/auth/verify")) return verify();
      if (url.endsWith("/keys")) return Response.json([]);
      return (await fetchImpl(url)) as Response;
    });
    const transport = new MultiMachineTransport({
      relayUrl,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetcher as typeof fetch,
      log: () => undefined,
    });
    try {
      await Promise.all([transport.addMachine("m-a"), transport.addMachine("m-b")]);
      await transport.addMachine("m-c");
      expect(["m-a", "m-b", "m-c"].every((id) => transport.machineReady(id))).toBe(true);
      expect(verify).toHaveBeenCalledTimes(1);
      expect(serverSockets.map((socket) => socket.token)).toEqual([token, token, token]);
    } finally {
      await transport.close();
    }
  });

  it("re-mints a refused or expiring credential without evicting its replacement", async () => {
    const now = Math.floor(Date.now() / 1000);
    const jwt = (exp: number, id: string) => `header.${btoa(JSON.stringify({ exp, id }))}.signature`;
    const first = jwt(now + 300, "first");
    const expiring = jwt(now + 2, "expiring");
    const replacement = jwt(now + 300, "replacement");
    const mint = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(expiring).mockResolvedValueOnce(replacement);
    const credentials = new RelayCredentials(mint);
    expect(await credentials.get()).toBe(first);
    credentials.invalidate(first);
    expect(await credentials.get()).toBe(expiring);
    expect(await credentials.get()).toBe(replacement);
    credentials.invalidate(first);
    expect(await credentials.get()).toBe(replacement);
    expect(mint).toHaveBeenCalledTimes(3);
  });

  it("caches a credential with UTF-8 claims in an unpadded base64url payload", async () => {
    const claims = JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300, name: "\u96ea" });
    const payload = b64(new TextEncoder().encode(claims)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const token = `header.${payload}.signature`;
    const mint = vi.fn().mockResolvedValue(token);
    const credentials = new RelayCredentials(mint);

    expect(await credentials.get()).toBe(token);
    expect(await credentials.get()).toBe(token);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it.each(["jwt", "opaque"])("uses current shared credentials for grants after a %s credential dial", async (format) => {
    const expires = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300 }));
    const first = format === "jwt" ? `header.${expires}.first` : "opaque-first";
    const replacement = format === "jwt" ? `header.${expires}.replacement` : "opaque-replacement";
    const mint = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(replacement);
    const credentials = new RelayCredentials(mint);
    const grantTokens: (string | null)[] = [];
    relay.on("connection", (socket) => {
      socket.on("room", (_, ack) => {
        credentials.invalidate(first);
        ack({ ok: true });
      });
    });
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`,
      machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      credentials,
      fetchImpl: async (url, init) => {
        if (!String(url).endsWith("/keys")) return new Response(null, { status: 404 });
        grantTokens.push(new Headers(init?.headers).get("authorization"));
        return Response.json(grants);
      },
    });

    await client.connect();

    expect(serverSockets[0]?.token).toBe(first);
    expect(grantTokens).toEqual([`Bearer ${replacement}`]);
    expect(mint).toHaveBeenCalledTimes(format === "jwt" ? 2 : 3);
  });

  it("serves the first command over the relay while ICE is stalled, and ignores ICE after close", async () => {
    let releaseIce!: (response: Response) => void;
    const stalled = new Promise<Response>((resolve) => { releaseIce = resolve; });
    const peerFactory = vi.fn(makeControllablePeer);
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: (async (url: string) => url.endsWith("/ice-servers") ? stalled : fetchImpl(url)) as typeof fetch,
      peerFactory,
    });
    const connected = client.connect();
    try {
      // Times out on the old serial ICE path. Leave time to release the request on failure.
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([connected, new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error("connect waited for ICE")), 1_000);
        })]);
      } finally {
        clearTimeout(deadline);
      }
      expect(client.transportInfo().mode).toBe("relay");
      client.send({ type: "session.list" });
      await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
      expect(peerFactory).not.toHaveBeenCalled();
      await client.close();
    } finally {
      releaseIce(Response.json({ iceServers: [] }));
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(peerFactory).not.toHaveBeenCalled();
  });

  it("releases the socket and peer when the initial grant fetch fails, then permits retry", async () => {
    let failGrants!: (error: Error) => void;
    const unavailable = new Promise<never>((_, reject) => { failGrants = reject; });
    const peerFactory = vi.fn(() => {
      const peer = makeControllablePeer();
      return { ...peer, close: vi.fn(peer.close) };
    });
    let fetcher: typeof fetch = (async (url: string) => {
      if (url.endsWith("/keys")) return unavailable;
      return fetchImpl(url);
    }) as typeof fetch;
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: (...args) => fetcher(...args),
      peerFactory,
      log: () => undefined,
    });
    const connecting = client.connect();
    const rejected = expect(connecting).rejects.toThrow("grant service unavailable");
    await vi.waitFor(() => expect(peerFactory).toHaveBeenCalledTimes(1));

    failGrants(new Error("grant service unavailable"));
    await rejected;
    expect(peerFactory.mock.results[0]!.value.close).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(serverSockets[0]?.connected).toBe(false));

    fetcher = fetchImpl as unknown as typeof fetch;
    await client.connect();
    expect(client.send({ type: "session.list" })).toBe(true);
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
    expect(serverSockets).toHaveLength(2);
  });

  it("settles setup on close even when the socket never acknowledges the join", async () => {
    const emit = vi.fn();
    const disconnect = vi.fn();
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      socketFactory: () => ({
        on: () => undefined,
        once: (event, handler) => { if (event === "connect") queueMicrotask(handler); },
        off: () => undefined,
        emit,
        connect: () => undefined,
        disconnect,
      }),
    });
    const rejected = expect(client.connect()).rejects.toThrow("relay connection closed during setup");
    await vi.waitFor(() => {
      expect(emit).toHaveBeenCalledWith("room", { type: "machine.join", machineId: MACHINE_ID }, expect.any(Function));
    });

    await client.close();
    await rejected;
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("tries ICE again with a new credential after an actual bearer refusal", async () => {
    const expires = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300 }));
    const first = `header.${expires}.first`;
    const second = `header.${expires}.second`;
    const mint = vi.fn().mockResolvedValueOnce(Response.json({ token: first }))
      .mockResolvedValueOnce(Response.json({ token: second }));
    const iceTokens: string[] = [];
    const fetcher = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/auth/verify")) return mint();
      if (!url.endsWith("/ice-servers")) return fetchImpl(url);
      const token = new Headers(init?.headers).get("authorization") ?? "";
      iceTokens.push(token);
      return token === `Bearer ${second}`
        ? Response.json({ iceServers: [], ttlSeconds: 3600 })
        : new Response(null, { status: 401 });
    };
    const peerFactory = vi.fn(makeControllablePeer);
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetcher as typeof fetch,
      peerFactory,
    });
    await client.connect();
    await vi.waitFor(() => expect(peerFactory).toHaveBeenCalledTimes(1));
    expect(iceTokens).toEqual([`Bearer ${first}`, `Bearer ${second}`]);
    expect(mint).toHaveBeenCalledTimes(2);
  });

  /*
    The shipped defect: `fs.roots` is not a session command, and the scope table only named three
    commands, so it was sealed as `{ scope: "session", sessionId: undefined }` - a key lookup that
    misses, after which `emitFrame` returns having sent nothing at all. The symptom was a client
    waiting out its own deadline: `ETIMEDOUT: fs.roots.result timed out for '<machineId>'`, with no
    frame on the wire and nothing in any log to say why. Asserted on the frame rather than on a
    reply because "nothing was sent" is the whole of the bug.
  */
  it("sends a root-scoped fs command machine-scoped, under the machine key", async () => {
    await client.connect();
    client.send({ type: "fs.roots", machineId: MACHINE_ID, requestId: "r-1" });
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
    const frame = uplink.frames[0] as { scope: string; sessionId?: string; nonce: string; ciphertext: string };
    expect(frame.scope).toBe("machine");
    // The relay refuses a session-scoped frame with no session id as malformed, so an absent
    // `sessionId` here is not cosmetic - see `RelayFrame.Room` in payloads.go.
    expect(frame.sessionId).toBeUndefined();
    expect(JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, machineKey)!)).toEqual(
      { type: "fs.roots", machineId: MACHINE_ID, requestId: "r-1" },
    );
  });

  it("sends the offer signal and prefers the open data channel for frames", async () => {
    const peer = makeControllablePeer();
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      peerFactory: (opts) => { peer.opts = opts; return peer as unknown as RtcDataPeer; },
    });
    await client.connect();
    peer.fireOffer();
    await vi.waitFor(() => expect(uplink.signals).toHaveLength(1));
    const offer = uplink.signals[0] as { machineId: string; peerId: string; body: { kind: string; sdp: string } };
    expect(offer.machineId).toBe(MACHINE_ID);
    expect(offer.peerId).not.toBe("");
    expect(offer.body).toEqual({ kind: "offer", sdp: "v=0-offer" });
    expect((peer.opts as { iceServers: unknown }).iceServers).toEqual([{ urls: ["stun:s:3478"] }]);

    // floor before open
    client.send({ type: "session.list" });
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
    expect(peer.sent).toHaveLength(0);

    // channel after open
    peer.fireOpen();
    client.send({ type: "session.list" });
    await vi.waitFor(() => expect(peer.sent).toHaveLength(1));
    expect(uplink.frames).toHaveLength(1); // unchanged
    const frame = JSON.parse(peer.sent[0]!) as { scope: string; nonce: string; ciphertext: string };
    expect(frame.scope).toBe("machine");
    expect(JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, machineKey)!)).toEqual({ type: "session.list" });

    // back to the floor after close
    peer.fireClose();
    client.send({ type: "session.list" });
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(2));
    expect(peer.sent).toHaveLength(1);
  });

  it("delivers inbound channel frames through onEvent like socket frames", async () => {
    const peer = makeControllablePeer();
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      peerFactory: () => peer as unknown as RtcDataPeer,
    });
    await client.connect();
    peer.fireOpen();
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const sealed = secretboxSeal(JSON.stringify({ type: "session.list.result", sessions: [] }), machineKey);
    peer.fireMessage(JSON.stringify({
      type: "relay.frame", scope: "machine", machineId: MACHINE_ID,
      nonce: sealed.nonce, ciphertext: sealed.ciphertext,
    }));
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual({ type: "session.list.result", sessions: [] });
  });

  it("re-establishes a closed data path with a new peerId under backoff, floor meanwhile", async () => {
    const peers: ReturnType<typeof makeControllablePeer>[] = [];
    const logs: string[] = [];
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      peerFactory: () => { const p = makeControllablePeer(); peers.push(p); return p as never; },
      dataPathRetry: { baseMs: 5, maxMs: 20 },
      log: (line) => logs.push(line),
    });
    await client.connect();
    peers[0]!.fireOffer();
    await vi.waitFor(() => expect(uplink.signals).toHaveLength(1));
    peers[0]!.fireOpen();
    await vi.waitFor(() => expect(client.dataPathOpen).toBe(true));

    peers[0]!.fireClose(); // drop the channel
    expect(client.dataPathOpen).toBe(false);
    // floor carries frames while re-establishing
    client.send({ type: "session.list" });
    await vi.waitFor(() => expect(uplink.frames.length).toBeGreaterThan(0));
    // a fresh attempt arrives with a NEW peerId
    await vi.waitFor(() => expect(peers.length).toBeGreaterThanOrEqual(2));
    peers.at(-1)!.fireOffer();
    await vi.waitFor(() => expect(uplink.signals.length).toBeGreaterThanOrEqual(2));
    const ids = (uplink.signals as { peerId: string }[]).map((s) => s.peerId);
    expect(new Set(ids).size).toBe(ids.length); // every attempt has its own peerId
    peers.at(-1)!.fireOpen();
    await vi.waitFor(() => expect(client.dataPathOpen).toBe(true));
    expect(logs.some((l) => l.includes("data path open"))).toBe(true);
    expect(logs.some((l) => l.includes("relay-socket floor"))).toBe(true);
  });

  it("disposes a failed peer before its replacement and ignores late callbacks", async () => {
    const peers: ControllablePeer[] = [];
    const closePeer = vi.fn();
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      peerFactory: () => {
        const peer = makeControllablePeer();
        peer.close = () => { closePeer(peer); peer.fireState("closed"); };
        peers.push(peer);
        return peer;
      },
      dataPathRetry: { baseMs: 5, maxMs: 20 },
      log: () => undefined,
    });
    await client.connect();
    await vi.waitFor(() => expect(peers).toHaveLength(1));
    const first = peers[0]!;
    first.fireOpen();
    first.fireState("failed");
    expect(closePeer.mock.calls).toEqual([[first]]);
    expect(client.dataPathOpen).toBe(false);

    const event = { type: "session.list.result", sessions: [] };
    const received = vi.fn();
    client.onEvent(received);
    first.fireOffer();
    first.fireMessage(JSON.stringify({
      type: "relay.frame", scope: "machine", machineId: MACHINE_ID,
      ...secretboxSeal(JSON.stringify(event), machineKey),
    }));
    expect(received).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(peers).toHaveLength(2));
    peers[1]!.fireOpen();
    expect(uplink.signals).toEqual([]);
    expect(client.dataPathOpen).toBe(true);
    await client.close();
    expect(closePeer.mock.calls).toEqual([[first], [peers[1]]]);
  });

  it("retries a peer that reports failure during start", async () => {
    const closed = vi.fn();
    let attempts = 0;
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      peerFactory: () => {
        const peer = makeControllablePeer();
        if (++attempts === 1) {
          peer.start = async () => { peer.fireState("failed"); };
          peer.close = closed;
        } else {
          peer.start = async () => { peer.fireOpen(); };
        }
        return peer;
      },
      dataPathRetry: { baseMs: 5, maxMs: 20 },
      log: () => undefined,
    });
    await client.connect();
    await vi.waitFor(() => expect(client.dataPathOpen).toBe(true));
    expect(attempts).toBe(2);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("re-joins rooms, re-fetches grants, and restarts the data path after a relay drop", async () => {
    const peers: ReturnType<typeof makeControllablePeer>[] = [];
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      peerFactory: () => { const p = makeControllablePeer(); peers.push(p); return p as never; },
      dataPathRetry: { baseMs: 5, maxMs: 20 },
      log: () => undefined,
    });
    await client.connect();
    peers[0]!.fireOffer();
    await vi.waitFor(() => expect(uplink.signals).toHaveLength(1));
    peers[0]!.fireOpen();
    await vi.waitFor(() => expect(client.dataPathOpen).toBe(true));
    const joinsBefore = uplink.joins.length;
    const fetchesBefore = keysFetches;

    // Drop the transport with no close frame — a network failure, not an eviction. A *coded*
    // close preceded by `revoked`/`fenced` is what tells the client not to reconnect.
    serverSockets.at(-1)!.drop();
    // The socket auto-reconnects; the client re-joins + re-fetches (long-tracked DESIGN.md section 11 follow-up)
    await vi.waitFor(() => expect(uplink.joins.length).toBeGreaterThan(joinsBefore), { timeout: 10_000 });
    await vi.waitFor(() => expect(keysFetches).toBeGreaterThan(fetchesBefore), { timeout: 10_000 });
    // the OPEN channel survived the relay blip: it does not depend on the relay socket
    expect(client.dataPathOpen).toBe(true);
    expect(peers).toHaveLength(1);

    peers[0]!.fireClose(); // now the channel itself dies (network change / ICE failure)
    // the supervisor establishes a fresh attempt on the reconnected relay
    await vi.waitFor(() => expect(peers.length).toBeGreaterThanOrEqual(2), { timeout: 10_000 });
  }, 20_000);

  it("reports a connection that came back by itself, after re-joining, and not the first connect", async () => {
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      log: () => undefined,
    });
    // What each connection received, in wire order: one WebSocket preserves it, so a frame the
    // reconnect handler sends lands after the re-join only if the re-join was emitted first.
    // `relay.on` replaces the suite's handler, so this one answers the joins itself.
    const wire: string[][] = [];
    relay.on("connection", (socket) => {
      const log: string[] = [];
      wire.push(log);
      socket.on("room", (raw, ack) => {
        log.push(`room:${(raw as { type: string }).type}`);
        ack({ ok: true });
      });
      socket.on("frame", () => log.push("frame"));
    });
    let reconnects = 0;
    client.onReconnect(() => {
      reconnects += 1;
      client.send({ type: "session.list" }); // what the controller's re-attach stands for
    });
    await client.connect();
    expect(reconnects).toBe(0); // the first connect is not a *re*connect

    serverSockets.at(-1)!.drop();

    await vi.waitFor(() => expect(reconnects).toBe(1), { timeout: 10_000 });
    await vi.waitFor(() => expect(wire.at(-1)).toContain("frame"));
    const after = wire.at(-1)!;
    expect(after.indexOf("room:machine.join")).toBeGreaterThanOrEqual(0);
    expect(after.indexOf("room:machine.join")).toBeLessThan(after.indexOf("frame"));
  }, 20_000);

  it("resume() drops a data channel that still says open, so commands take the relay floor", async () => {
    const peers: ReturnType<typeof makeControllablePeer>[] = [];
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      peerFactory: () => { const p = makeControllablePeer(); peers.push(p); return p as never; },
      dataPathRetry: { baseMs: 60_000, maxMs: 60_000 },
      log: () => undefined,
    });
    await client.connect();
    peers[0]!.fireOffer();
    await vi.waitFor(() => expect(uplink.signals).toHaveLength(1));
    peers[0]!.fireOpen();
    await vi.waitFor(() => expect(client.dataPathOpen).toBe(true));

    let reconnects = 0;
    client.onReconnect(() => { reconnects += 1; });

    client.resume();

    // Off the channel at once - it may be dead without knowing it - and onto the floor.
    expect(client.dataPathOpen).toBe(false);
    // And reported like a reconnect: whatever the dead channel swallowed needs replaying too.
    expect(reconnects).toBe(1);
    const framesBefore = uplink.frames.length;
    client.send({ type: "session.list" });
    await vi.waitFor(() => expect(uplink.frames.length).toBeGreaterThan(framesBefore));
    // And re-established straight away rather than after the (minute-long) retry backoff.
    await vi.waitFor(() => expect(peers.length).toBe(2), { timeout: 3_000 });
  });

  it("session.attach joins the room before the frame goes out", async () => {
    await client.connect();
    client.send({ type: "session.attach", sessionId: "s-1", fromSeq: 0 });
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
    expect(uplink.joins).toContainEqual({ type: "session.join", sessionId: "s-1" });
    // join arrived before the frame (ack-gated ordering)
    const frame = uplink.frames[0] as { scope: string; sessionId: string; nonce: string; ciphertext: string };
    expect(frame.scope).toBe("session");
    expect(JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, sessionKey)!).type).toBe("session.attach");
  });

  it("session.detach leaves the room", async () => {
    await client.connect();
    client.send({ type: "session.detach", sessionId: "s-1" });
    await vi.waitFor(() => expect(uplink.joins).toContainEqual({ type: "session.leave", sessionId: "s-1" }));
  });

  it("keeps the session attached when it is closed and reopened during a relay outage", async () => {
    const delivered: unknown[] = [];
    relay.removeAllListeners("connection");
    relay.on("connection", (socket) => {
      const joined = new Set<string>();
      socket.on("room", (raw, ack) => {
        const room = raw as { type: string; sessionId?: string };
        if (room.type === "session.join") joined.add(room.sessionId!);
        if (room.type === "session.leave") joined.delete(room.sessionId!);
        ack({ ok: true });
      });
      socket.on("frame", (raw) => {
        const frame = raw as { sessionId: string; nonce: string; ciphertext: string };
        if (joined.has(frame.sessionId)) delivered.push(JSON.parse(secretboxOpen(frame, sessionKey)!));
      });
    });
    const disconnected = new Promise<void>((resolve) => {
      client = new RelayTransportClient({
        relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
        identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
        fetchImpl: fetchImpl as unknown as typeof fetch,
        socketFactory: (relayUrl, getToken) => {
          const socket = createRelayWsSocket({ relayUrl, getToken, retry: { baseMs: 10, maxMs: 20 } });
          socket.once("disconnect", () => resolve());
          return socket;
        },
      });
    });
    const attach = (fromSeq: number): ClientCommandMsg => ({ type: "session.attach", sessionId: "s-1", fromSeq });
    await client.connect();
    client.send(attach(0));
    await vi.waitFor(() => expect(delivered).toContainEqual(attach(0)));

    serverSockets[0]!.drop();
    await disconnected;
    client.send({ type: "session.detach", sessionId: "s-1" });
    client.send(attach(42));
    await vi.waitFor(() => expect(delivered).toContainEqual(attach(42)));

    const input: ClientCommandMsg = {
      type: "session.input", sessionId: "s-1", text: "current", userId: "u-1", clientMsgId: "current",
      mentions: [], queueWhenBusy: false, steer: false,
    };
    client.send(input);
    await vi.waitFor(() => expect(delivered).toContainEqual(input));
  });

  it.each(["detach", "reattach", "denied"] as const)("handles %s before the pending join acknowledgement", async (action) => {
    let acknowledge: ((result: { ok: boolean }) => void) | undefined;
    relay.removeAllListeners("connection");
    relay.on("connection", (socket) => {
      socket.on("frame", (frame) => uplink.frames.push(frame));
      socket.on("room", (raw, ack) => {
        const request = raw as { type: string; sessionId?: string };
        uplink.joins.push(request);
        if (request.type === "session.join") acknowledge = ack;
        else ack({ ok: true });
      });
    });
    const attach = (fromSeq: number): ClientCommandMsg => ({ type: "session.attach", sessionId: "s-1", fromSeq });
    const input = (text: string): ClientCommandMsg => ({
      type: "session.input", sessionId: "s-1", text, userId: "u-1", clientMsgId: text,
      mentions: [], queueWhenBusy: false, steer: false,
    });
    await client.connect();
    client.send(attach(0));
    client.send(input("old"));
    if (action !== "denied") client.send({ type: "session.detach", sessionId: "s-1" });
    if (action === "reattach") {
      client.send(attach(42));
      client.send(input("current"));
    }
    await vi.waitFor(() => expect(acknowledge).toBeDefined());
    expect(uplink.frames).toEqual([]);
    const received = new Promise<void>((resolve) => {
      client.onEvent((event) => { if (event.type === "presence") resolve(); });
    });
    acknowledge!({ ok: action !== "denied" });
    serverSockets[0]!.emit("presence", { type: "presence", sessionId: "s-1", viewers: [] });
    await received;
    client.send({ type: "session.list" });
    const expectedFrames = action === "reattach" ? 3 : 1;
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(expectedFrames));

    const sessionRooms = uplink.joins.filter((request) => (request as { sessionId?: string }).sessionId === "s-1");
    expect(sessionRooms).toEqual([
      { type: "session.join", sessionId: "s-1" },
      ...(action === "detach" ? [{ type: "session.leave", sessionId: "s-1" }] : []),
    ]);
    if (action === "reattach") {
      const commands = uplink.frames.slice(0, -1).map((raw) => {
        const frame = raw as { nonce: string; ciphertext: string };
        return JSON.parse(secretboxOpen(frame, sessionKey)!);
      });
      expect(commands).toEqual([attach(42), input("current")]);
    }
  });

  it("replays an unacknowledged session join once when the relay socket reconnects", async () => {
    const joins: FakeRelayConnection[] = [];
    relay.removeAllListeners("connection");
    relay.on("connection", (socket) => {
      socket.on("frame", (frame) => uplink.frames.push(frame));
      socket.on("room", (raw, ack) => {
        if ((raw as { type: string }).type === "session.join") {
          joins.push(socket);
          if (socket === serverSockets[0]) return;
        }
        ack({ ok: true });
      });
    });
    await client.connect();
    client.send({ type: "session.attach", sessionId: "s-1", fromSeq: 4 });
    await vi.waitFor(() => expect(joins).toEqual([serverSockets[0]]));
    expect(uplink.frames).toEqual([]);
    serverSockets[0]!.drop();
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(1), { timeout: 3_000 });
    expect(joins).toEqual([serverSockets[0], serverSockets[1]]);
    const frame = uplink.frames[0] as { nonce: string; ciphertext: string };
    expect(JSON.parse(secretboxOpen(frame, sessionKey)!)).toMatchObject({ type: "session.attach", fromSeq: 4 });
  });

  it("decrypts inbound frames and drops garbage", async () => {
    await client.connect();
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const event = { type: "session.event", sessionId: "s-1", seq: 1, ts: new Date().toISOString(), event: { kind: "assistant_text", data: { text: "hi" } } };
    const sealed = secretboxSeal(JSON.stringify(event), sessionKey);
    const server = serverSockets[0]!;
    server.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1", ...sealed });
    server.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1", nonce: "x", ciphertext: "y" });
    server.emit("frame", { garbage: true });
    server.emit("frame", { type: "relay.frame", scope: "session", machineId: "other", sessionId: "s-1", ...sealed });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual(event);
  });

  /**
   * **The attach for a session this client holds no key for still goes out, sealed under the
   * machine key.**
   *
   * Without this it is discarded, and the discard is a deadlock rather than a delay: the attach is
   * the request that would *cause* the grant it needs, so the machine never learns anyone asked,
   * and `refetchOnce` cannot repair it because it re-fetches grants without resending what it
   * dropped. `cadre attach` on such a session exited 0 having joined nothing.
   *
   * `s-9` has no grant, which is both the "session the machine no longer has" case and the
   * room-join race in one fixture.
   */
  it("seals an attach under the machine key when it holds no session key", async () => {
    await client.connect();
    client.send({ type: "session.attach", sessionId: "s-9", fromSeq: 0 });

    await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
    const frame = uplink.frames[0] as { scope: string; sessionId: string; nonce: string; ciphertext: string };
    // Encryption scope only: still session-scoped and still naming the session, so the relay routes
    // and authorizes it exactly as before. Only the key differs.
    expect(frame.scope).toBe("session");
    expect(frame.sessionId).toBe("s-9");
    expect(JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, machineKey)!).type)
      .toBe("session.attach");
  });

  /** The session key is still preferred, so the ordinary path is byte-for-byte what it was. */
  it("still uses the session key for an attach when it holds one", async () => {
    await client.connect();
    client.send({ type: "session.attach", sessionId: "s-1", fromSeq: 0 });

    await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
    const frame = uplink.frames[0] as { nonce: string; ciphertext: string };
    expect(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, sessionKey)).not.toBeNull();
  });

  /** And nothing else falls back: a command that is not an attach is still held for its own key. */
  it("does not fall back to the machine key for any other session command", async () => {
    await client.connect();
    client.send({ type: "session.input", sessionId: "s-9", text: "hi", userId: "u-1", clientMsgId: "u-1-0", mentions: [], queueWhenBusy: false, steer: false });

    // Nothing went out, and the client asked for grants instead - the pre-existing behaviour.
    await vi.waitFor(() => expect(keysFetches).toBeGreaterThan(1));
    expect(uplink.frames).toHaveLength(0);
  });

  /**
   * Issue #994 §3 (from #798): the grant for a session was published after this client fetched
   * grants, and its push reached nobody because the client had not joined its user room yet. The
   * first command for that session used to be dropped, and only the next one worked. It is held,
   * and goes out - in order, with what followed it - once the re-fetch it provoked finds the key.
   */
  describe("a session command sent before its key arrives", () => {
    const input = (sessionId: string, text: string): ClientCommandMsg => ({
      type: "session.input", sessionId, text, userId: "u-1", clientMsgId: `u-1-${text}`, mentions: [], queueWhenBusy: false, steer: false,
    });
    const textsUnder = (key: string): string[] => uplink.frames.flatMap((raw) => {
      const frame = raw as { nonce: string; ciphertext: string };
      const plain = secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, key);
      return plain === null ? [] : [(JSON.parse(plain) as { text: string }).text];
    });
    /** The next `/keys` answers from `grants` as they are *now*, and only once released. */
    const stallNextKeys = (): (() => void) => {
      let release: (() => void) | undefined;
      const stalled = new Promise<void>((resolve) => { release = resolve; });
      const snapshot = [...grants];
      const baseline = fetchImpl.getMockImplementation()!;
      fetchImpl.mockImplementationOnce(async (url: string) => {
        if (!url.endsWith(`/machines/${MACHINE_ID}/keys`)) return baseline(url);
        keysFetches += 1;
        await stalled;
        return { ok: true, status: 200, json: async () => snapshot };
      });
      return () => release!();
    };

    it("is held until the re-fetch finds the key, then sent in order", async () => {
      await client.connect();
      const lateKey = generateSymmetricKey();
      grants = [...grants, grantFor("session", lateKey, "s-2")]; // stored, never pushed

      expect(client.send(input("s-2", "first"))).toBe(true);
      expect(client.send(input("s-2", "second"))).toBe(true);

      await vi.waitFor(() => expect(uplink.frames).toHaveLength(2));
      expect(textsUnder(lateKey)).toEqual(["first", "second"]);
    });

    it("is dropped, and said so, once a fetch that began after it finds no key", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await client.connect();
        client.send(input("s-nowhere", "lost"));
        await vi.waitFor(() => expect(errors.mock.calls.flat().join(" "))
          .toContain("dropped 1 command(s) for machine=m-1 session=s-nowhere"));
        expect(uplink.frames).toHaveLength(0);
      } finally {
        errors.mockRestore();
      }
    });

    it("is released by a pushed grant without waiting for the fetch", async () => {
      await client.connect();
      const release = stallNextKeys();
      const fetchesBefore = keysFetches;
      client.send(input("s-3", "waiting"));
      await vi.waitFor(() => expect(keysFetches).toBe(fetchesBefore + 1));

      const lateKey = generateSymmetricKey();
      serverSockets[0]!.emit("key.grant", { type: "key.grant", grant: grantFor("session", lateKey, "s-3") });
      await vi.waitFor(() => expect(textsUnder(lateKey)).toEqual(["waiting"]));

      release();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(uplink.frames).toHaveLength(1);
    });

    it("is not dropped by a fetch that began before it was held", async () => {
      await client.connect();
      const release = stallNextKeys();
      const fetchesBefore = keysFetches;
      // An inbound frame for a session with no key starts the fetch that stalls.
      serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-unknown", ...secretboxSeal("{}", generateSymmetricKey()) });
      await vi.waitFor(() => expect(keysFetches).toBe(fetchesBefore + 1));

      const lateKey = generateSymmetricKey();
      grants = [...grants, grantFor("session", lateKey, "s-4")];
      client.send(input("s-4", "after the fetch began"));
      release();

      await vi.waitFor(() => expect(textsUnder(lateKey)).toEqual(["after the fetch began"]));
      expect(keysFetches).toBeGreaterThanOrEqual(fetchesBefore + 2);
    });
  });

  it("re-fetches grants once when a frame arrives for an unknown session key", async () => {
    await client.connect();
    const lateKey = generateSymmetricKey();
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const event = { type: "session.event", sessionId: "s-2", seq: 1, ts: new Date().toISOString(), event: { kind: "status", data: {} } };
    const sealed = secretboxSeal(JSON.stringify(event), lateKey);
    grants = [...grants, grantFor("session", lateKey, "s-2")];
    serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-2", ...sealed });
    await vi.waitFor(() => expect(keysFetches).toBe(2)); // dropped + one-shot refetch
  });

  /**
   * `KeyGrant.senderPublicKey` is asserted by the relay. Without a pin, a relay that substitutes its
   * own keypair hands the client a key *it* chose and reads everything sealed with it — the 0b trust
   * boundary. The pin is the whole of the defence, so it is asserted from both sides: a grant from
   * the pinned key still works, and one from any other key buys the impostor nothing.
   */
  describe("machine key pinning", () => {
    const impostorKp = generateSigningKeyPair();
    const impostorGrant = (scope: "machine" | "session", key: string, sessionId?: string): KeyGrant => {
      const sealed = boxSeal(key, convertPublicKey(userKp.publicKey)!, convertSecretKey(impostorKp.secretKey));
      return {
        scope, machineId: MACHINE_ID, sessionId, granteeUserId: "u-1",
        boxedKey: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: impostorKp.publicKey,
      };
    };
    const pinnedClient = (log?: (line: string) => void) => new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      pinnedMachinePublicKey: machineKp.publicKey,
      ...(log === undefined ? {} : { log }),
    });

    it("uses a grant sealed by the pinned machine key", async () => {
      client = pinnedClient();
      await client.connect();
      const events: unknown[] = [];
      client.onEvent((event) => events.push(event));
      const event = { type: "session.event", sessionId: "s-1", seq: 1, ts: new Date().toISOString(), event: { kind: "status", data: {} } };
      const sealed = secretboxSeal(JSON.stringify(event), sessionKey);
      serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1", ...sealed });
      await vi.waitFor(() => expect(events).toHaveLength(1));
    });

    it("refuses a grant sealed by any other key, and cannot then read that scope", async () => {
      const logged: string[] = [];
      client = pinnedClient((line) => logged.push(line));
      const substituted = generateSymmetricKey();
      grants = [impostorGrant("machine", substituted), impostorGrant("session", substituted, "s-1")];
      await client.connect();
      const events: unknown[] = [];
      client.onEvent((event) => events.push(event));
      // A frame the impostor sealed with the key it planted stays unreadable.
      const event = { type: "session.event", sessionId: "s-1", seq: 1, ts: new Date().toISOString(), event: { kind: "status", data: {} } };
      const sealed = secretboxSeal(JSON.stringify(event), substituted);
      serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1", ...sealed });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(events).toHaveLength(0);
      // And nothing the client sends is sealed to the planted key either — it has no key at all.
      uplink.frames.length = 0;
      client.send({ type: "session.input", sessionId: "s-1", userId: "u-1", text: "secret", clientMsgId: "m-1", mentions: [], queueWhenBusy: false, steer: false });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(uplink.frames).toHaveLength(0);
      expect(logged.join(" ")).toContain("not pinned");
    });

    it("refuses a live key.grant push from an unpinned key", async () => {
      client = pinnedClient(() => undefined);
      await client.connect();
      const planted = generateSymmetricKey();
      serverSockets[0]!.emit("key.grant", { type: "key.grant", grant: impostorGrant("session", planted, "s-9") });
      const events: unknown[] = [];
      client.onEvent((event) => events.push(event));
      const event = { type: "session.event", sessionId: "s-9", seq: 1, ts: new Date().toISOString(), event: { kind: "status", data: {} } };
      const sealed = secretboxSeal(JSON.stringify(event), planted);
      serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-9", ...sealed });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(events).toHaveLength(0);
    });
  });

  /**
   * Issue #870: a revocation rotates every scope key. A reply the machine queued on a data channel
   * under the old key can arrive after the new grant, so the replaced key must still open inbound
   * frames -- while everything this client sends is sealed under the new one.
   */
  it("still opens a frame sealed under the key a rotation just replaced", async () => {
    await client.connect();
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const rotated = generateSymmetricKey();
    serverSockets[0]!.emit("key.grant", { type: "key.grant", grant: grantFor("session", rotated, "s-1") });
    const event = (seq: number) => ({ type: "session.event", sessionId: "s-1", seq, ts: new Date().toISOString(), event: { kind: "status", data: {} } });
    // The grant push lands before anything sealed under the new key can be opened.
    await vi.waitFor(async () => {
      serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1", ...secretboxSeal(JSON.stringify(event(1)), rotated) });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(events.length).toBeGreaterThanOrEqual(1);
    });
    const before = events.length;
    serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1", ...secretboxSeal(JSON.stringify(event(2)), sessionKey) });
    await vi.waitFor(() => expect(events.length).toBe(before + 1));

    uplink.frames.length = 0;
    client.send({ type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "m-1", mentions: [], queueWhenBusy: false, steer: false });
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
    const sent = uplink.frames[0] as { nonce: string; ciphertext: string };
    expect(secretboxOpen({ nonce: sent.nonce, ciphertext: sent.ciphertext }, rotated)).not.toBeNull();
  });

  /**
   * Issue #870: a frame that no held key opens is most likely under a key the machine rotated, and
   * the client re-fetches its grants -- once per key change, not once per frame.
   */
  it("re-fetches grants once when a frame opens under no key it holds", async () => {
    await client.connect();
    const fetchesAfterConnect = keysFetches;
    const rotated = generateSymmetricKey();
    grants = [grantFor("machine", machineKey), grantFor("session", rotated, "s-1")];
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const event = { type: "session.event", sessionId: "s-1", seq: 1, ts: new Date().toISOString(), event: { kind: "status", data: {} } };
    const frame = () => ({ type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1", ...secretboxSeal(JSON.stringify(event), rotated) });
    serverSockets[0]!.emit("frame", frame());
    serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1", nonce: "x", ciphertext: "y" });
    await vi.waitFor(() => expect(keysFetches).toBe(fetchesAfterConnect + 1));
    await vi.waitFor(async () => {
      serverSockets[0]!.emit("frame", frame());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(events.length).toBeGreaterThanOrEqual(1);
    });
    expect(keysFetches).toBe(fetchesAfterConnect + 1);
  });

  /**
   * Issue #870, from the independent review: a grant fetch in flight when a rotated grant is pushed
   * returns the rows as they stood before it, and applying them would reinstate the old key -- the
   * one a revoked user holds -- while hiding the rollback behind the previous-key fallback.
   */
  it("does not let a fetch overtaken by a pushed rotation reinstate the old key", async () => {
    await client.connect();
    let release: (() => void) | undefined;
    const stalled = new Promise<void>((resolve) => { release = resolve; });
    const snapshot = [...grants];
    const baseline = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementationOnce(async (url: string) => {
      if (!url.endsWith(`/machines/${MACHINE_ID}/keys`)) return baseline(url);
      keysFetches += 1;
      await stalled;
      return { ok: true, status: 200, json: async () => snapshot };
    });
    const fetchesBefore = keysFetches;
    // A miss starts the fetch that stalls.
    serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-unknown", ...secretboxSeal("{}", generateSymmetricKey()) });
    await vi.waitFor(() => expect(keysFetches).toBe(fetchesBefore + 1));

    const rotated = generateSymmetricKey();
    serverSockets[0]!.emit("key.grant", { type: "key.grant", grant: grantFor("session", rotated, "s-1") });
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const event = { type: "session.event", sessionId: "s-1", seq: 1, ts: new Date().toISOString(), event: { kind: "status", data: {} } };
    await vi.waitFor(async () => {
      serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1", ...secretboxSeal(JSON.stringify(event), rotated) });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(events.length).toBeGreaterThanOrEqual(1);
    });
    release!();
    await new Promise((resolve) => setTimeout(resolve, 30));

    uplink.frames.length = 0;
    client.send({ type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "m-2", mentions: [], queueWhenBusy: false, steer: false });
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
    const sent = uplink.frames[0] as { nonce: string; ciphertext: string };
    expect(secretboxOpen({ nonce: sent.nonce, ciphertext: sent.ciphertext }, rotated)).not.toBeNull();
  });

  /**
   * Issue #870: two fetches can answer out of order, and no client-side ordering can tell which saw
   * the newer rows. A fetched key equal to the one the scope's current key replaced is a rollback.
   */
  it("ignores a later fetch that would roll a rotated key back", async () => {
    await client.connect();
    const rotated = generateSymmetricKey();
    const miss = (sessionId: string) =>
      serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId, ...secretboxSeal("{}", generateSymmetricKey()) });
    grants = [grantFor("machine", machineKey), grantFor("session", rotated, "s-1")];
    let before = keysFetches;
    miss("s-miss-1");
    await vi.waitFor(() => expect(keysFetches).toBe(before + 1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // A stale answer, as a fetch the relay served before the rotation would give.
    grants = [grantFor("machine", machineKey), grantFor("session", sessionKey, "s-1")];
    before = keysFetches;
    miss("s-miss-2");
    await vi.waitFor(() => expect(keysFetches).toBe(before + 1));
    await new Promise((resolve) => setTimeout(resolve, 20));

    uplink.frames.length = 0;
    client.send({ type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "m-3", mentions: [], queueWhenBusy: false, steer: false });
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
    const sent = uplink.frames[0] as { nonce: string; ciphertext: string };
    expect(secretboxOpen({ nonce: sent.nonce, ciphertext: sent.ciphertext }, rotated)).not.toBeNull();
  });

  /** A re-fetch that failed recovered nothing, so the next unopenable frame may ask again. */
  it("asks again after a re-fetch for an unopenable frame fails", async () => {
    await client.connect();
    const rotated = generateSymmetricKey();
    const fetchesBefore = keysFetches;
    keysStatus = 503;
    const event = { type: "session.event", sessionId: "s-1", seq: 1, ts: new Date().toISOString(), event: { kind: "status", data: {} } };
    const frame = () => ({ type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1", ...secretboxSeal(JSON.stringify(event), rotated) });
    serverSockets[0]!.emit("frame", frame());
    await vi.waitFor(() => expect(keysFetches).toBe(fetchesBefore + 1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    keysStatus = 200;
    grants = [grantFor("machine", machineKey), grantFor("session", rotated, "s-1")];
    const events: unknown[] = [];
    client.onEvent((e) => events.push(e));
    serverSockets[0]!.emit("frame", frame());
    await vi.waitFor(() => expect(keysFetches).toBe(fetchesBefore + 2));
    await vi.waitFor(async () => {
      serverSockets[0]!.emit("frame", frame());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(events.length).toBeGreaterThanOrEqual(1);
    });
  });

  /**
   * Issue #876: trust on first use. With no out-of-band key the client used to believe whatever
   * `senderPublicKey` the relay served; now the first grant that opens pins its sender.
   */
  /**
   * Issue #980: in a trusted workspace the relay re-seals keys it holds to an admitted reader. Such
   * a grant is sealed by the relay's key, named by `GET /machines/{id}/relay-key`, and must be
   * accepted beside the pinned machine key -- never pinned as the machine key, never reported as
   * one that changed. Any other unpinned sender is still refused.
   */
  describe("relay-sealed grants", () => {
    const relayKp = generateSigningKeyPair();
    const impostorKp = generateSigningKeyPair();
    const sealedBy = (sender: { publicKey: string; secretKey: string }, scope: "machine" | "session", key: string, sessionId?: string): KeyGrant => {
      const sealed = boxSeal(key, convertPublicKey(userKp.publicKey)!, convertSecretKey(sender.secretKey));
      return {
        scope, machineId: MACHINE_ID, sessionId, granteeUserId: "u-1",
        boxedKey: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: sender.publicKey,
      };
    };
    const pinnedClient = (pins: Map<string, string>, changes: unknown[], explicit?: string) =>
      new RelayTransportClient({
        relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
        identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
        fetchImpl: fetchImpl as unknown as typeof fetch,
        machineKeyPins: {
          get: (id: string) => pins.get(id),
          trust: (id: string, key: string) => {
            if (!pins.has(id)) pins.set(id, key);
            return pins.get(id)!;
          },
        },
        onMachineKeyChanged: (change) => changes.push(change),
        log: () => undefined,
        ...(explicit === undefined ? {} : { pinnedMachinePublicKey: explicit }),
      });
    const sendsUnder = async (key: string) => {
      uplink.frames.length = 0;
      client.send({ type: "session.list" });
      await vi.waitFor(() => expect(uplink.frames.length).toBeGreaterThan(0));
      const sent = uplink.frames[0] as { nonce: string; ciphertext: string };
      return secretboxOpen({ nonce: sent.nonce, ciphertext: sent.ciphertext }, key) !== null;
    };

    it("accepts a relay-sealed machine key beside an explicit machine pin, and reports no change", async () => {
      relayKeyStatus = 200;
      relayKeyValue = relayKp.publicKey;
      grants = [sealedBy(relayKp, "machine", machineKey)];
      const changes: unknown[] = [];
      client = pinnedClient(new Map(), changes, machineKp.publicKey);
      await client.connect();
      expect(await sendsUnder(machineKey)).toBe(true);
      expect(changes).toHaveLength(0);
    });

    it("never pins the relay key as the machine key on first use", async () => {
      relayKeyStatus = 200;
      relayKeyValue = relayKp.publicKey;
      grants = [sealedBy(relayKp, "machine", machineKey)];
      const pins = new Map<string, string>();
      client = pinnedClient(pins, []);
      await client.connect();
      expect(await sendsUnder(machineKey)).toBe(true);
      expect(pins.has(MACHINE_ID)).toBe(false);
      // The daemon's own grant, when it arrives, is what gets pinned.
      serverSockets[0]!.emit("key.grant", { type: "key.grant", grant: sealedBy(machineKp, "machine", machineKey) });
      await vi.waitFor(() => expect(pins.get(MACHINE_ID)).toBe(machineKp.publicKey));
    });

    it("still refuses an unpinned sender the relay did not name", async () => {
      relayKeyStatus = 200;
      relayKeyValue = relayKp.publicKey;
      const planted = generateSymmetricKey();
      grants = [sealedBy(machineKp, "machine", machineKey), sealedBy(impostorKp, "machine", planted)];
      const changes: unknown[] = [];
      client = pinnedClient(new Map(), changes, machineKp.publicKey);
      await client.connect();
      expect(await sendsUnder(machineKey)).toBe(true);
      expect(changes).toHaveLength(1);
    });

    it("refuses a relay-sealed grant when the relay names no key for this machine", async () => {
      relayKeyStatus = 200;
      relayKeyValue = undefined;
      grants = [sealedBy(relayKp, "machine", machineKey)];
      const changes: unknown[] = [];
      client = pinnedClient(new Map(), changes, machineKp.publicKey);
      await client.connect();
      uplink.frames.length = 0;
      client.send({ type: "session.list" });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(uplink.frames).toHaveLength(0);
      expect(changes).toHaveLength(1);
    });
  });

  describe("relay-sealed grants when the relay-key lookup fails", () => {
    const relayKp = generateSigningKeyPair();
    // Codex review of #980 PR 2, finding 1: with nothing pinned and `/relay-key` failing, a
    // relay-sealed grant must not be pinned as the machine key -- that pin would outlive every
    // later withdrawal of the relay key.
    it("pins nothing while the relay-key lookup is indeterminate", async () => {
      relayKeyStatus = 503;
      const sealed = boxSeal(machineKey, convertPublicKey(userKp.publicKey)!, convertSecretKey(relayKp.secretKey));
      grants = [{
        scope: "machine", machineId: MACHINE_ID, granteeUserId: "u-1",
        boxedKey: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: relayKp.publicKey,
      }];
      const pins = new Map<string, string>();
      client = new RelayTransportClient({
        relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
        identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
        fetchImpl: fetchImpl as unknown as typeof fetch,
        machineKeyPins: {
          get: (id: string) => pins.get(id),
          trust: (id: string, key: string) => {
            if (!pins.has(id)) pins.set(id, key);
            return pins.get(id)!;
          },
        },
        log: () => undefined,
      });
      await client.connect();
      expect(pins.has(MACHINE_ID)).toBe(false);
    });

    it("still pins the machine key on first use against a relay too old for the route", async () => {
      relayKeyStatus = 404;
      const pins = new Map<string, string>();
      client = new RelayTransportClient({
        relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
        identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
        fetchImpl: fetchImpl as unknown as typeof fetch,
        machineKeyPins: {
          get: (id: string) => pins.get(id),
          trust: (id: string, key: string) => {
            if (!pins.has(id)) pins.set(id, key);
            return pins.get(id)!;
          },
        },
        log: () => undefined,
      });
      await client.connect();
      expect(pins.get(MACHINE_ID)).toBe(machineKp.publicKey);
    });
  });

  describe("trust-on-first-use machine key pinning", () => {
    const impostorKp = generateSigningKeyPair();
    const impostorGrant = (scope: "machine" | "session", key: string, sessionId?: string): KeyGrant => {
      const sealed = boxSeal(key, convertPublicKey(userKp.publicKey)!, convertSecretKey(impostorKp.secretKey));
      return {
        scope, machineId: MACHINE_ID, sessionId, granteeUserId: "u-1",
        boxedKey: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: impostorKp.publicKey,
      };
    };
    const memoryPins = () => {
      const pins = new Map<string, string>();
      return {
        pins,
        store: {
          get: (id: string) => pins.get(id),
          trust: (id: string, key: string) => {
            if (!pins.has(id)) pins.set(id, key);
            return pins.get(id)!;
          },
        },
      };
    };
    const tofuClient = (store: { get(id: string): string | undefined; trust(id: string, key: string): string }, changes: unknown[], explicit?: string) =>
      new RelayTransportClient({
        relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
        identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
        fetchImpl: fetchImpl as unknown as typeof fetch,
        machineKeyPins: store,
        onMachineKeyChanged: (change) => changes.push(change),
        log: () => undefined,
        ...(explicit === undefined ? {} : { pinnedMachinePublicKey: explicit }),
      });

    it("pins the first key whose grant opens", async () => {
      const { pins, store } = memoryPins();
      client = tofuClient(store, []);
      await client.connect();
      expect(pins.get(MACHINE_ID)).toBe(machineKp.publicKey);
    });

    it("refuses a later grant sealed by another key, and says so once", async () => {
      const { store } = memoryPins();
      store.trust(MACHINE_ID, machineKp.publicKey);
      const changes: unknown[] = [];
      client = tofuClient(store, changes);
      await client.connect();
      const planted = generateSymmetricKey();
      serverSockets[0]!.emit("key.grant", { type: "key.grant", grant: impostorGrant("session", planted, "s-1") });
      serverSockets[0]!.emit("key.grant", { type: "key.grant", grant: impostorGrant("session", planted, "s-2") });
      await vi.waitFor(() => expect(changes).toHaveLength(1));
      expect(changes[0]).toEqual({ machineId: MACHINE_ID, pinned: machineKp.publicKey, offered: impostorKp.publicKey });
      // The substituted key opens nothing, and the genuine one is still in use.
      const events: unknown[] = [];
      client.onEvent((event) => events.push(event));
      const event = { type: "session.event", sessionId: "s-1", seq: 1, ts: new Date().toISOString(), event: { kind: "status", data: {} } };
      serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1", ...secretboxSeal(JSON.stringify(event), planted) });
      serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1", ...secretboxSeal(JSON.stringify(event), sessionKey) });
      await vi.waitFor(() => expect(events).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(events).toHaveLength(1);
    });

    it("stays quiet about a row from another key that this identity cannot open", async () => {
      const { store } = memoryPins();
      store.trust(MACHINE_ID, machineKp.publicKey);
      // The fork dialog's own deposit: sealed by this user *to* the machine, served back on /keys.
      const deposit = boxSeal(generateSymmetricKey(), convertPublicKey(machineKp.publicKey)!, convertSecretKey(userKp.secretKey));
      grants = [...grants, {
        scope: "session", machineId: MACHINE_ID, sessionId: "s-forked", granteeUserId: "u-1",
        boxedKey: deposit.ciphertext, nonce: deposit.nonce, senderPublicKey: userKp.publicKey,
      }];
      const changes: unknown[] = [];
      client = tofuClient(store, changes);
      await client.connect();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(changes).toHaveLength(0);
    });

    it("installs nothing when another tab pinned a different key first", async () => {
      // The store already trusts somebody else by the time this client asks: its `get` ran before.
      const pins = new Map<string, string>();
      let asked = false;
      const store = {
        get: () => (asked ? pins.get(MACHINE_ID) : undefined),
        trust: (id: string, key: string) => {
          asked = true;
          if (!pins.has(id)) pins.set(id, impostorKp.publicKey);
          void key;
          return pins.get(id)!;
        },
      };
      const changes: unknown[] = [];
      client = tofuClient(store, changes);
      await client.connect();
      expect(changes).toHaveLength(1);
      // The genuine machine's grants lost the race for the pin, so nothing they sealed is installed:
      // neither the machine key (the grant that asked the store) nor the session key.
      uplink.frames.length = 0;
      client.send({ type: "session.list" });
      client.send({ type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "m-9", mentions: [], queueWhenBusy: false, steer: false });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(uplink.frames).toHaveLength(0);
    });

    it("ignores another machine's grant rather than pinning or installing it", async () => {
      const { pins, store } = memoryPins();
      const other = generateSigningKeyPair();
      const foreignKey = generateSymmetricKey();
      const sealed = boxSeal(foreignKey, convertPublicKey(userKp.publicKey)!, convertSecretKey(other.secretKey));
      // Served first, so without the check it would win the pin for this machine.
      grants = [{
        scope: "session", machineId: "m-other", sessionId: "s-1", granteeUserId: "u-1",
        boxedKey: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: other.publicKey,
      }, ...grants];
      client = tofuClient(store, []);
      await client.connect();
      expect(pins.get(MACHINE_ID)).toBe(machineKp.publicKey);
    });

    it("never writes an explicit pin to the store", async () => {
      const { pins, store } = memoryPins();
      client = tofuClient(store, [], machineKp.publicKey);
      await client.connect();
      expect(pins.size).toBe(0);
    });
  });

  it("accepts live key.grant events", async () => {
    await client.connect();
    const lateKey = generateSymmetricKey();
    serverSockets[0]!.emit("key.grant", { type: "key.grant", grant: grantFor("session", lateKey, "s-3") });
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const event = { type: "session.event", sessionId: "s-3", seq: 1, ts: new Date().toISOString(), event: { kind: "status", data: {} } };
    const sealed = secretboxSeal(JSON.stringify(event), lateKey);
    await vi.waitFor(async () => {
      serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-3", ...sealed });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(events.length).toBeGreaterThanOrEqual(1);
    });
  });

  it("rejects connect when machine.join is denied", async () => {
    const denied = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: "denied-machine",
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: (async (url: string) => {
        if (url.endsWith("/auth/challenge")) return { ok: true, json: async () => ({ challengeId: "c", nonce: b64(new Uint8Array(32)) }) };
        if (url.endsWith("/auth/verify")) return { ok: true, json: async () => ({ token: "tok", principal: { kind: "user", id: "u-1" } }) };
        return { ok: true, json: async () => [] };
      }) as unknown as typeof fetch,
    });
    relay.removeAllListeners("connection");
    relay.on("connection", (socket) => {
      socket.on("room", (_req, ack) => ack({ ok: false }));
    });
    await expect(denied.connect()).rejects.toThrow(/denied/);
    await denied.close();
  });

  it("dispatches plaintext relay presence events", async () => {
    await client.connect();
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const msg = { type: "presence", sessionId: "s-1", viewers: [{ userId: "u-1", name: "Y", verified: true }] };
    serverSockets[0]!.emit("presence", msg);
    serverSockets[0]!.emit("presence", { bad: true });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual(msg);
  });

  describe("binary frames over the relay", () => {
    const PAYLOAD = Uint8Array.from({ length: 512 }, (_, i) => (i * 17) % 256);

    it("carries a binary frame in the sealed envelope, machine-scoped by default", async () => {
      await client.connect();
      expect(client.sendBinary({ type: "fs.readFile.chunk", requestId: "r-1", final: true }, PAYLOAD)).toBe(true);

      await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
      const frame = uplink.frames[0] as { scope: string; nonce: string; ciphertext: string };
      expect(frame.scope).toBe("machine");
      // Still end-to-end encrypted: the relay sees no header and no bytes.
      expect(JSON.stringify(frame)).not.toContain("fs.readFile.chunk");
      const envelope = JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, machineKey)!) as
        { type: string; header: { type: string; requestId: string }; payloadB64: string };
      expect(envelope.type).toBe("binary.frame");
      expect(envelope.header).toEqual({ type: "fs.readFile.chunk", requestId: "r-1", final: true });
      expect([...Buffer.from(envelope.payloadB64, "base64")]).toEqual([...PAYLOAD]);
    });

    it("routes a session-scoped binary frame on the header's sessionId", async () => {
      await client.connect();
      client.sendBinary({ type: "fs.readFile.chunk", requestId: "r-2", sessionId: "s-1" }, PAYLOAD);

      await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
      const frame = uplink.frames[0] as { scope: string; sessionId: string; nonce: string; ciphertext: string };
      expect(frame.scope).toBe("session");
      expect(frame.sessionId).toBe("s-1");
      // Sealed under the *session* key, not the machine key.
      expect(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, machineKey)).toBeNull();
      const envelope = JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, sessionKey)!) as
        { payloadB64: string };
      expect([...Buffer.from(envelope.payloadB64, "base64")]).toEqual([...PAYLOAD]);
    });

    it("delivers an inbound binary frame to onBinary, and not to onEvent", async () => {
      await client.connect();
      const frames: { header: { type: string }; payload: Uint8Array }[] = [];
      const events: unknown[] = [];
      client.onBinary((frame) => frames.push(frame));
      client.onEvent((event) => events.push(event));

      const sealed = secretboxSeal(JSON.stringify({
        type: "binary.frame",
        header: { type: "fs.readFile.chunk", requestId: "r-3" },
        payloadB64: Buffer.from(PAYLOAD).toString("base64"),
      }), machineKey);
      serverSockets[0]!.emit("frame", {
        type: "relay.frame", scope: "machine", machineId: MACHINE_ID,
        nonce: sealed.nonce, ciphertext: sealed.ciphertext,
      });

      await vi.waitFor(() => expect(frames).toHaveLength(1));
      expect(frames[0]!.header.type).toBe("fs.readFile.chunk");
      expect([...frames[0]!.payload]).toEqual([...PAYLOAD]);
      expect(events).toHaveLength(0);
    });

    it("rides the WebRTC data channel when it is open, and the socket floor when it is not", async () => {
      const peer = makeControllablePeer();
      client = new RelayTransportClient({
        relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
        identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
        fetchImpl: fetchImpl as unknown as typeof fetch,
        peerFactory: () => peer as unknown as RtcDataPeer,
      });
      await client.connect();

      // floor before open
      client.sendBinary({ type: "fs.readFile.chunk", requestId: "r-4" }, PAYLOAD);
      await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
      expect(peer.sent).toHaveLength(0);

      // channel after open — same envelope, one fewer hop
      peer.fireOpen();
      client.sendBinary({ type: "fs.readFile.chunk", requestId: "r-5" }, PAYLOAD);
      await vi.waitFor(() => expect(peer.sent).toHaveLength(1));
      expect(uplink.frames).toHaveLength(1); // unchanged
      const frame = JSON.parse(peer.sent[0]!) as { nonce: string; ciphertext: string };
      const envelope = JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, machineKey)!) as
        { type: string; header: { requestId: string }; payloadB64: string };
      expect(envelope.type).toBe("binary.frame");
      expect(envelope.header.requestId).toBe("r-5");
      expect([...Buffer.from(envelope.payloadB64, "base64")]).toEqual([...PAYLOAD]);
    });

    it("receives a binary frame back over the data channel", async () => {
      const peer = makeControllablePeer();
      client = new RelayTransportClient({
        relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
        identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
        fetchImpl: fetchImpl as unknown as typeof fetch,
        peerFactory: () => peer as unknown as RtcDataPeer,
      });
      await client.connect();
      peer.fireOpen();
      const frames: { header: { requestId: string }; payload: Uint8Array }[] = [];
      client.onBinary((frame) => frames.push(frame));

      const sealed = secretboxSeal(JSON.stringify({
        type: "binary.frame",
        header: { type: "fs.readFile.chunk", requestId: "r-6" },
        payloadB64: Buffer.from(PAYLOAD).toString("base64"),
      }), machineKey);
      peer.fireMessage(JSON.stringify({
        type: "relay.frame", scope: "machine", machineId: MACHINE_ID,
        nonce: sealed.nonce, ciphertext: sealed.ciphertext,
      }));

      await vi.waitFor(() => expect(frames).toHaveLength(1));
      expect(frames[0]!.header.requestId).toBe("r-6");
      expect([...frames[0]!.payload]).toEqual([...PAYLOAD]);
    });

    it("refuses to send with no socket", () => {
      expect(client.sendBinary({ type: "fs.readFile.chunk", requestId: "r-7" }, PAYLOAD)).toBe(false);
    });

    /**
     * §7.11. A 1 MiB payload — `FsManager`'s default read frame — is four times what SCTP will
     * carry in one message, so before this it could only ever take the relay hop.
     */
    describe("oversized payloads on the data channel", () => {
      const BIG = Uint8Array.from({ length: 1024 * 1024 }, (_, i) => (i * 31 + (i >> 7)) % 256);
      const BIG_HEADER = { type: "fs.readFile.chunk", requestId: "r-big", seq: 4, final: true } as const;

      function peerClient(peer: ControllablePeer): RelayTransportClient {
        return new RelayTransportClient({
          relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
          identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
          fetchImpl: fetchImpl as unknown as typeof fetch,
          peerFactory: () => peer as unknown as RtcDataPeer,
        });
      }

      const unsealEnvelope = (wire: string) => {
        const frame = JSON.parse(wire) as { nonce: string; ciphertext: string };
        return JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, machineKey)!) as
          { type: string; header: BinaryFrameHeaderMsg; payloadB64: string };
      };

      it("splits it into chunks that each fit, instead of falling to the relay hop", async () => {
        const peer = makeControllablePeer();
        client = peerClient(peer);
        await client.connect();
        peer.fireOpen();

        expect(client.sendBinary(BIG_HEADER, BIG)).toBe(true);
        await vi.waitFor(() => expect(peer.sent.length).toBeGreaterThan(1));
        expect(uplink.frames).toHaveLength(0); // none of it took the relay hop

        const envelopes = peer.sent.map((wire) => {
          expect(exceedsMessageLimit(wire)).toBe(false);
          return unsealEnvelope(wire);
        });
        envelopes.forEach((envelope, i) => {
          expect(envelope.header.type).toBe(TRANSPORT_CHUNK);
          expect(envelope.header.seq).toBe(i);
          expect(envelope.header.final).toBe(i === envelopes.length - 1);
        });
        // One group, and its id is the transport's own — the payload's `requestId`/`seq`/`final`
        // belong to `fs.readFile.chunk` and are still intact inside.
        expect(new Set(envelopes.map((e) => e.header.requestId)).size).toBe(1);
        expect(envelopes[0]!.header.requestId).not.toBe(BIG_HEADER.requestId);

        const reassembler = new BinaryChunkReassembler();
        const restored = envelopes
          .map((envelope) => reassembler.accept(fromBinaryEnvelope(envelope as never)!))
          .filter((frame) => frame !== null);
        expect(restored).toHaveLength(1);
        expect(restored[0]!.header).toEqual(BIG_HEADER);
        expect(Buffer.from(restored[0]!.payload).equals(Buffer.from(BIG))).toBe(true);
      });

      it("copies the routing scope onto each chunk so a session frame still seals and routes", async () => {
        const peer = makeControllablePeer();
        client = peerClient(peer);
        await client.connect();
        peer.fireOpen();

        client.sendBinary({ ...BIG_HEADER, sessionId: "s-1" }, BIG);
        await vi.waitFor(() => expect(peer.sent.length).toBeGreaterThan(1));
        for (const wire of peer.sent) {
          const frame = JSON.parse(wire) as { scope: string; sessionId?: string; nonce: string; ciphertext: string };
          expect(frame.scope).toBe("session");
          expect(frame.sessionId).toBe("s-1");
          // Sealed under the session key the routing scope selects, not the machine key.
          expect(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, machineKey)).toBeNull();
          expect(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, sessionKey)).not.toBeNull();
        }
      });

      it("hands onBinary the frame the peer sent, not the chunks it was split into", async () => {
        const peer = makeControllablePeer();
        client = peerClient(peer);
        await client.connect();
        peer.fireOpen();
        const frames: { header: BinaryFrameHeaderMsg; payload: Uint8Array }[] = [];
        client.onBinary((frame) => frames.push(frame));

        for (const chunk of chunkBinaryFrame(BIG_HEADER, BIG)!) {
          const sealed = secretboxSeal(JSON.stringify(chunk), machineKey);
          peer.fireMessage(JSON.stringify({
            type: "relay.frame", scope: "machine", machineId: MACHINE_ID,
            nonce: sealed.nonce, ciphertext: sealed.ciphertext,
          }));
        }

        await vi.waitFor(() => expect(frames).toHaveLength(1));
        expect(frames[0]!.header).toEqual(BIG_HEADER);
        expect(Buffer.from(frames[0]!.payload).equals(Buffer.from(BIG))).toBe(true);
      });

      it("reassembles a transfer that starts on the channel and finishes on the socket floor", async () => {
        const peer = makeControllablePeer();
        client = peerClient(peer);
        await client.connect();
        peer.fireOpen();
        const frames: { header: BinaryFrameHeaderMsg; payload: Uint8Array }[] = [];
        client.onBinary((frame) => frames.push(frame));

        const chunks = chunkBinaryFrame(BIG_HEADER, BIG)!;
        const send = (chunk: unknown, viaChannel: boolean) => {
          const sealed = secretboxSeal(JSON.stringify(chunk), machineKey);
          const frame = {
            type: "relay.frame", scope: "machine", machineId: MACHINE_ID,
            nonce: sealed.nonce, ciphertext: sealed.ciphertext,
          };
          if (viaChannel) peer.fireMessage(JSON.stringify(frame));
          else serverSockets[0]!.emit("frame", frame);
        };
        chunks.slice(0, 2).forEach((chunk) => send(chunk, true));
        peer.fireClose();
        chunks.slice(2).forEach((chunk) => send(chunk, false));

        await vi.waitFor(() => expect(frames).toHaveLength(1), { timeout: 5000 });
        expect(Buffer.from(frames[0]!.payload).equals(Buffer.from(BIG))).toBe(true);
      });

      it("still uses the relay floor for an oversized frame it cannot split", async () => {
        const peer = makeControllablePeer();
        client = peerClient(peer);
        await client.connect();
        peer.fireOpen();

        // A chunk is never chunked again: were it, one hostile frame could unfold without bound.
        // 300 KiB rather than 1 MiB only because socket.io's own default packet ceiling is 1 MB,
        // and this asserts the *routing* decision, not what the floor can carry.
        const overSctp = Uint8Array.from({ length: 300 * 1024 }, (_, i) => i % 256);
        client.sendBinary({ type: TRANSPORT_CHUNK, requestId: "chk-x", seq: 0, final: true }, overSctp);
        await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
        expect(peer.sent).toHaveLength(0);
      });
    });

    /**
     * §7.13. The floor has a ceiling of its own, and until this it was socket.io's unchosen 1 MB
     * default — under which a 1 MiB `fs.readFile` frame (~1.86 MB sealed and twice base64'd) was
     * not slow but *fatal*: socket.io answers an oversized packet by closing the connection, and
     * that connection carries every other session this client has open.
     *
     * The server in this suite is a plain `new Server(httpServer)`, i.e. that same default, which
     * is deliberate: these tests prove the frames leaving this client fit the floor **as it ships
     * by default**, not merely as the relay now configures it.
     */
    describe("oversized payloads on the socket floor", () => {
      const BIG = Uint8Array.from({ length: 1024 * 1024 }, (_, i) => (i * 17 + (i >> 5)) % 256);
      const BIG_HEADER = { type: "fs.readFile.chunk", requestId: "r-floor", seq: 0, final: true } as const;

      const unseal = (frame: unknown) => {
        const { nonce, ciphertext } = frame as { nonce: string; ciphertext: string };
        return JSON.parse(secretboxOpen({ nonce, ciphertext }, machineKey)!) as
          { type: string; header: BinaryFrameHeaderMsg; payloadB64: string };
      };
      /** The unsplittable frame the refusal path exists for: a chunk is never nested. */
      const unsplittable = { type: TRANSPORT_CHUNK, requestId: "chk-huge", seq: 0, final: true } as const;
      const overCeiling = Uint8Array.from({ length: 900 * 1024 }, (_, i) => i % 256);

      it("splits it with no data path at all, so the relay never sees an oversized packet", async () => {
        await client.connect();
        const expected = chunkBinaryFrame(BIG_HEADER, BIG)!.length;
        expect(expected).toBeGreaterThan(1);

        expect(client.sendBinary(BIG_HEADER, BIG)).toBe(true);
        await vi.waitFor(() => expect(uplink.frames).toHaveLength(expected));

        for (const frame of uplink.frames) {
          expect(exceedsMessageLimit(JSON.stringify(frame))).toBe(false);
        }
        const reassembler = new BinaryChunkReassembler();
        const restored = uplink.frames
          .map((frame) => reassembler.accept(fromBinaryEnvelope(unseal(frame) as never)!))
          .filter((frame) => frame !== null);
        expect(restored).toHaveLength(1);
        expect(restored[0]!.header).toEqual(BIG_HEADER);
        expect(Buffer.from(restored[0]!.payload).equals(Buffer.from(BIG))).toBe(true);
      });

      it("leaves the socket alive, so the traffic beside it is untouched", async () => {
        await client.connect();
        expect(serverSockets).toHaveLength(1);
        const chunks = chunkBinaryFrame(BIG_HEADER, BIG)!.length;

        client.sendBinary(BIG_HEADER, BIG);
        await vi.waitFor(() => expect(uplink.frames).toHaveLength(chunks));
        client.send({ type: "session.list" });

        // The unrelated command lands on the *same* server socket, and is the command that was
        // sent rather than merely one more frame. A refused packet would have closed that socket,
        // and socket.io-client would have healed it by redialling — so a second entry in
        // `serverSockets` is the signature of the disconnect even when the traffic recovers.
        await vi.waitFor(() => expect(uplink.frames).toHaveLength(chunks + 1));
        expect(unseal(uplink.frames.at(-1))).toEqual({ type: "session.list" });
        expect(serverSockets).toHaveLength(1);
        expect(serverSockets[0]!.connected).toBe(true);
      });

      it("drops an unsplittable frame over the relay ceiling instead of letting it close the socket", async () => {
        const lines: string[] = [];
        client = new RelayTransportClient({
          relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
          identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
          fetchImpl: fetchImpl as unknown as typeof fetch,
          log: (line) => lines.push(line),
        });
        await client.connect();

        // False, not true: a caller with a text encoding to fall back on has to be able to tell
        // that nothing went out. Reporting success for a dropped frame is the failure mode that
        // makes this indistinguishable from a reply that is merely slow.
        expect(client.sendBinary(unsplittable, overCeiling)).toBe(false);

        await vi.waitFor(() => expect(lines).toHaveLength(1));
        expect(lines[0]).toContain(`${MAX_RELAY_FRAME_BYTES}-byte relay frame budget`);
        expect(uplink.frames).toHaveLength(0);
        expect(serverSockets).toHaveLength(1);
        expect(serverSockets[0]!.connected).toBe(true);
      });

      it("still sends a frame that fits, unsplit", async () => {
        await client.connect();
        const small = Uint8Array.from({ length: 4096 }, (_, i) => i % 256);
        client.sendBinary({ type: "fs.readFile.chunk", requestId: "r-small", final: true }, small);

        await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
        expect(unseal(uplink.frames[0]).header.type).toBe("fs.readFile.chunk");
      });
    });
  });

  /**
   * §7.14. The text path in both directions. A command over the relay's frame budget — a
   * multi-megabyte paste into a prompt is the realistic one — used to be dropped by this client,
   * and an event over it used to be dropped by the daemon.
   *
   * The server here is a plain `new Server(httpServer)` with socket.io's own `1e6` default, so
   * "the frames leaving this client fit" is measured against the floor as it ships, not as the
   * relay configures it.
   */
  describe("oversized text frames", () => {
    const bigInput = (bytes: number): ClientCommandMsg => ({
      type: "session.input", sessionId: "s-1", userId: "u-1", clientMsgId: "c-1",
      text: "p".repeat(bytes), mentions: [], queueWhenBusy: false, steer: false,
    });

    /**
     * The command the daemon would end up with, given the frames this client emitted. Keyed the way
     * the daemon keys it — by the frame's own scope — so a chunk sealed under the wrong key would
     * fail here exactly as it would there.
     */
    function rebuild(frames: unknown[]): unknown[] {
      const reassembler = new BinaryChunkReassembler();
      const out: unknown[] = [];
      for (const frame of frames) {
        expect(exceedsMessageLimit(JSON.stringify(frame), MAX_RELAY_FRAME_BYTES)).toBe(false);
        const { nonce, ciphertext, sessionId } = frame as { nonce: string; ciphertext: string; sessionId?: string };
        const message = JSON.parse(secretboxOpen({ nonce, ciphertext }, sessionId === undefined ? machineKey : sessionKey)!) as
          { type: string };
        if (message.type !== "binary.frame") { out.push(message); continue; }
        const complete = reassembler.accept(fromBinaryEnvelope(message as never)!);
        if (complete) out.push(JSON.parse(textFromFrame(complete)!));
      }
      return out;
    }

    it("splits a command over the budget, and leaves the socket carrying everything else", async () => {
      await client.connect();
      client.send(bigInput(2 * 1024 * 1024));

      await vi.waitFor(() => expect(uplink.frames.length).toBeGreaterThan(1));
      client.send({ type: "session.list" });
      // The unrelated command lands on the *same* socket: a refused packet would have closed it,
      // and socket.io-client would have healed that by redialling — a second entry in
      // `serverSockets` is the signature even when the traffic recovers.
      await vi.waitFor(() => expect(rebuild(uplink.frames).length).toBe(2));
      expect(rebuild(uplink.frames)).toEqual([bigInput(2 * 1024 * 1024), { type: "session.list" }]);
      expect(serverSockets).toHaveLength(1);
      expect(serverSockets[0]!.connected).toBe(true);
    });

    /** Only what would otherwise be dropped is split: this one crosses whole today, and still does. */
    it("leaves a command the floor can already carry whole", async () => {
      await client.connect();
      client.send(bigInput(400 * 1024));

      await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
      expect(rebuild(uplink.frames)).toEqual([bigInput(400 * 1024)]);
    });

    it("hands onEvent the event the daemon sent, not the chunks it arrived in", async () => {
      const events: DaemonEventMsg[] = [];
      await client.connect();
      client.onEvent((event) => events.push(event));
      const event = {
        type: "session.event", sessionId: "s-1", seq: 412, ts: "2026-08-14T00:00:00.000Z",
        event: { kind: "tool_result", data: { output: "x".repeat(2 * 1024 * 1024) } },
      };

      for (const chunk of chunkTextFrame(JSON.stringify(event), { machineId: MACHINE_ID, sessionId: "s-1" })!) {
        const sealed = secretboxSeal(JSON.stringify(chunk), sessionKey);
        serverSockets[0]!.emit("frame", {
          type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1",
          nonce: sealed.nonce, ciphertext: sealed.ciphertext,
        });
      }

      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0]).toEqual(event);
    });

    it("refuses a binary frame smuggled inside a text carrier", async () => {
      const events: DaemonEventMsg[] = [];
      const binaries: unknown[] = [];
      await client.connect();
      client.onEvent((event) => events.push(event));
      client.onBinary((frame) => binaries.push(frame));
      const smuggled = { type: "binary.frame", header: { type: "pty.output", requestId: "r-x" }, payloadB64: "AAAA" };

      for (const chunk of chunkTextFrame(JSON.stringify(smuggled), { machineId: MACHINE_ID, sessionId: "s-1" })!) {
        const sealed = secretboxSeal(JSON.stringify(chunk), sessionKey);
        serverSockets[0]!.emit("frame", {
          type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1",
          nonce: sealed.nonce, ciphertext: sealed.ciphertext,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(events).toHaveLength(0);
      expect(binaries).toHaveLength(0);
    });
  });

  /**
   * A relay client could not report that its connection had gone, which left the engine showing a
   * healthy transport for a socket that was not coming back.
   *
   * The **narrowness** here is the design, not an omission. socket.io reconnects by itself and
   * buffers emits while it is down, so a transport blip loses nothing: reporting one as a closed
   * connection would tear this client down, discard that buffer, and replace a self-healing outage
   * with a redial. Only a server-initiated disconnect never heals on its own.
   */
  describe("onClose", () => {
    /**
     * A socket.io socket this test drives directly. The live-server fixture above cannot produce a
     * *transient* disconnect reason on demand, and the distinction between the reasons is the whole
     * behaviour under test.
     */
    function fakeIoSocket() {
      const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
      const add = (event: string, cb: (...args: unknown[]) => void) => {
        listeners.set(event, [...(listeners.get(event) ?? []), cb]);
      };
      let disconnectCalls = 0;
      const socket = {
        on: (event: string, cb: (...args: unknown[]) => void) => { add(event, cb); return socket; },
        once: (event: string, cb: (...args: unknown[]) => void) => {
          // `connect()` awaits this one before it does anything else.
          if (event === "connect") queueMicrotask(() => cb());
          else add(event, cb);
          return socket;
        },
        off: (event: string, cb: (...args: unknown[]) => void) => {
          listeners.set(event, (listeners.get(event) ?? []).filter((h) => h !== cb));
          return socket;
        },
        emit: (_event: string, _payload: unknown, ack?: (result: { ok: boolean }) => void) => {
          ack?.({ ok: true });
          return socket;
        },
        disconnect: () => { disconnectCalls += 1; return socket; },
      };
      return {
        socket,
        fire: (event: string, ...args: unknown[]) => {
          for (const cb of [...(listeners.get(event) ?? [])]) cb(...args);
        },
        disconnectCalls: () => disconnectCalls,
      };
    }

    async function connectedWithFake() {
      const fake = fakeIoSocket();
      client = new RelayTransportClient({
        relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
        identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
        fetchImpl: fetchImpl as unknown as typeof fetch,
        socketFactory: () => fake.socket as unknown as RelaySocket,
      });
      await client.connect();
      const closes: { reason?: string }[] = [];
      client.onClose((info) => closes.push(info));
      return { fake, closes };
    }

    it("reports a disconnect the relay initiated, which socket.io will not retry", async () => {
      const { fake, closes } = await connectedWithFake();

      fake.fire("disconnect", "io server disconnect");

      expect(closes).toEqual([{ reason: "the relay closed this connection" }]);
    });

    it("stays quiet for a transport blip socket.io will heal by itself", async () => {
      const { fake, closes } = await connectedWithFake();

      fake.fire("disconnect", "transport close");
      fake.fire("disconnect", "ping timeout");

      expect(closes).toEqual([]);
    });

    it("stays quiet for a disconnect this process asked for", async () => {
      const { fake, closes } = await connectedWithFake();

      await client.close();
      fake.fire("disconnect", "io client disconnect");
      // Even a server-shaped reason arriving after our own close is the answer to it, not news.
      fake.fire("disconnect", "io server disconnect");

      expect(closes).toEqual([]);
    });

    it("announces once, however many disconnects follow", async () => {
      const { fake, closes } = await connectedWithFake();

      fake.fire("disconnect", "io server disconnect");
      fake.fire("disconnect", "io server disconnect");

      expect(closes).toHaveLength(1);
    });
  });

  /*
   * The regression: `fetchGrants` was `if (!res.ok) return;`. A relay that refuses the grants left
   * this client holding no key, after which `emitFrame` discards every outbound command *and
   * reports success*, and `onFrame` drops every inbound frame - an app that is connected, shows a
   * machine online, and cannot read or write a thing, with nothing anywhere saying why. It is a
   * state the relay reaches deliberately: `machine.join` admits a workspace member while `/keys`
   * admits only the owner or an explicit sharee.
   */
  describe("key grants the relay will not release", () => {
    function clientWith(recorder: {
      failures: unknown[]; restored: number; logs: string[];
    }): RelayTransportClient {
      return new RelayTransportClient({
        relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
        identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
        fetchImpl: fetchImpl as unknown as typeof fetch,
        log: (line) => recorder.logs.push(line),
        onKeyAccessFailure: (failure) => recorder.failures.push(failure),
        onKeyAccessRestored: () => { recorder.restored += 1; },
      });
    }

    it("says a refusal out loud, as the permanent answer it is", async () => {
      const seen = { failures: [] as unknown[], restored: 0, logs: [] as string[] };
      keysStatus = 401;
      client = clientWith(seen);

      await client.connect();

      expect(seen.failures).toEqual([{
        machineId: MACHINE_ID,
        status: 401,
        reason: "the relay refused the key grants (401)",
        // 401 is how the relay conceals "not the owner, and nobody has shared it with you". Only
        // that owner sharing it changes the answer, so pressing anything again is pointless -
        // which is the difference the app needs to word the notice correctly.
        permanent: true,
      }]);
      expect(seen.logs[0]).toContain("no key grants for machine=m-1");
    });

    it("marks a server-side failure as worth trying again", async () => {
      const seen = { failures: [] as unknown[], restored: 0, logs: [] as string[] };
      keysStatus = 503;
      client = clientWith(seen);

      await client.connect();

      expect(seen.failures).toEqual([{
        machineId: MACHINE_ID,
        status: 503,
        reason: "the relay refused the key grants (503)",
        // The relay answers a store outage with a 5xx precisely so it is not read as a missing
        // grant (`storeFailure`), and this is the client half of that distinction.
        permanent: false,
      }]);
    });

    it("says it once, not once per dropped frame", async () => {
      const seen = { failures: [] as unknown[], restored: 0, logs: [] as string[] };
      keysStatus = 401;
      client = clientWith(seen);
      await client.connect();

      // Every send is a key miss, and every miss re-fetches. Without the de-dup the user would get
      // one notice per command they typed.
      // Sent from inside the poll: the re-fetch is one-shot while it is in flight, so a send that
      // lands during it is not a miss that counts. Driving it until three fetches have happened is
      // what makes "three attempts, one notice" the thing being asserted.
      await vi.waitFor(() => {
        client.send({ type: "session.list" });
        expect(keysFetches).toBeGreaterThan(2);
      });

      expect(seen.failures).toHaveLength(1);
    });

    /*
     * The second half of the same regression, and the one the user actually felt: the refusal was
     * *reported* but `send` still answered "sent". So `engine.send` returned true, no
     * `SendFailureNotice` was written, no spawn failure was raised, and typing into a machine
     * nobody had shared looked exactly like typing into one that was thinking about it.
     */
    it("reports non-delivery once the refusal is known, instead of eating the command", async () => {
      const seen = { failures: [] as unknown[], restored: 0, logs: [] as string[] };
      keysStatus = 401;
      client = clientWith(seen);
      await client.connect();

      expect(client.send({ type: "session.list" })).toBe(false);
      // An attach answers from the same knowledge rather than from its room-join ack, which lands
      // after the call returns.
      expect(client.send({ type: "session.attach", sessionId: "s-1", fromSeq: 0 })).toBe(false);
      // Nothing reached the wire, which is the state the answer is describing.
      expect(uplink.frames).toHaveLength(0);
    });

    it("keeps answering \"sent\" while a key is merely still in flight", async () => {
      const seen = { failures: [] as unknown[], restored: 0, logs: [] as string[] };
      // A 5xx is the relay saying its store is down, not that this user is refused - and the frame
      // dropped during it is one the next fetch makes sendable. Failing it would put a notice in
      // front of the reader for an outage that heals itself.
      keysStatus = 503;
      client = clientWith(seen);
      await client.connect();

      expect(client.send({ type: "session.list" })).toBe(true);
    });

    it("answers \"sent\" again the moment the refusal is lifted", async () => {
      const seen = { failures: [] as unknown[], restored: 0, logs: [] as string[] };
      keysStatus = 401;
      client = clientWith(seen);
      await client.connect();
      expect(client.send({ type: "session.list" })).toBe(false);

      // The owner shares the machine. The refused send is itself the miss that re-fetches, so the
      // recovery arrives on the back of the very command that reported the failure.
      // Driven from inside the poll, as the de-dup case above is: the re-fetch is one-shot while
      // it is in flight, so the send that reported the failure is not itself the miss that heals it.
      keysStatus = 200;
      await vi.waitFor(() => {
        client.send({ type: "session.list" });
        expect(seen.restored).toBe(1);
      });

      expect(client.send({ type: "session.list" })).toBe(true);
    });

    /**
     * **A key fetch that has been overtaken does not get to decide what `send` says.**
     *
     * Two fetches really can be in the air at once: `refetchOnce` serialises the ones it starts, but
     * a reconnect fetches outside it (the `connect` handler re-joins its rooms and re-fetches), so a
     * re-fetch already running and a reconnect's own fetch overlap. Whichever resolves last used to
     * win, and that is not whichever asked last - so the older answer could overwrite the newer one.
     *
     * Staged in the direction that hurts: an outage's 503 is *transient*, so landing late it would
     * clear a refusal the newer fetch has just re-confirmed, and the app would go back to answering
     * "sent" for a machine that is still dropping every frame.
     */
    it.each([
      {
        answer: "503",
        response: () => ({ ok: false, status: 503, json: async () => ({}) }),
        log: "the relay refused the key grants (503)",
      },
      {
        answer: "unreadable JSON",
        response: () => ({
          ok: true, status: 200,
          json: async () => { throw new SyntaxError("invalid JSON"); },
        }),
        log: "the key grants could not be read",
      },
      {
        answer: "a non-list response",
        response: () => ({ ok: true, status: 200, json: async () => ({}) }),
        log: "the key grants were not a list",
      },
      {
        answer: "an empty grant list",
        response: () => ({ ok: true, status: 200, json: async () => [] }),
        log: "the relay released no key grants",
      },
    ])("ignores $answer from a key fetch that a newer one has already overtaken", async ({ response, log }) => {
      const seen = { failures: [] as unknown[], restored: 0, logs: [] as string[] };
      let finishOlderFetch: (() => void) | undefined;
      const gatedFetch = vi.fn(async (url: string, init?: unknown) => {
        if (!url.endsWith(`/machines/${MACHINE_ID}/keys`)) {
          return (fetchImpl as unknown as typeof fetch)(url as string, init as RequestInit);
        }
        keysFetches += 1;
        // The first keys fetch (connect's) and the third (the reconnect's) answer at once; the
        // second is held open until the test hands it its answer.
        if (keysFetches === 2) {
          await new Promise<void>((resolve) => { finishOlderFetch = resolve; });
          return response();
        }
        return { ok: false, status: keysStatus, json: async () => ({}) };
      });
      keysStatus = 401;
      client = new RelayTransportClient({
        relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
        identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
        fetchImpl: gatedFetch as unknown as typeof fetch,
        log: (line) => seen.logs.push(line),
        onKeyAccessFailure: (failure) => seen.failures.push(failure),
        onKeyAccessRestored: () => { seen.restored += 1; },
      });
      await client.connect();
      expect(client.send({ type: "session.list" })).toBe(false);

      // The refused send starts fetch #2, which this test holds open.
      await vi.waitFor(() => expect(finishOlderFetch).toBeDefined());

      // The socket vanishes and comes back, and the reconnect's own fetch (#3) re-confirms the 401
      // while #2 is still in the air.
      serverSockets[0]?.drop();
      await vi.waitFor(() => {
        expect(seen.logs.filter((line) => line.includes("the relay refused the key grants (401)"))).toHaveLength(2);
      });

      // Only now does the overtaken fetch land, carrying the older, softer answer.
      finishOlderFetch!();
      await vi.waitFor(() => expect(seen.logs.some((line) => line.includes(log))).toBe(true));

      // Still refused, because the answer that decides is the newest one asked for - not the last
      // one to arrive.
      expect(client.send({ type: "session.list" })).toBe(false);
      expect(seen.failures).toEqual([expect.objectContaining({ status: 401, permanent: true })]);
    });

    it("takes the refusal back once a grant is deposited", async () => {
      const seen = { failures: [] as unknown[], restored: 0, logs: [] as string[] };
      keysStatus = 401;
      client = clientWith(seen);
      await client.connect();
      expect(seen.failures).toHaveLength(1);

      // The owner shares the machine; the very next miss picks the grant up.
      keysStatus = 200;
      client.send({ type: "session.list" });

      await vi.waitFor(() => expect(seen.restored).toBe(1));
      // ...and the machine key really is held now, so the resend goes out sealed.
      client.send({ type: "session.list" });
      await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
    });

    it("says so when a 200 releases nothing, which is the same client as a 401", async () => {
      const seen = { failures: [] as unknown[], restored: 0, logs: [] as string[] };
      // What the relay sends a *permitted* user before anyone has deposited a grant. It was the
      // one answer that stayed silent: 200, no key, and every frame dropped regardless.
      grants = [];
      client = clientWith(seen);

      await client.connect();

      expect(seen.failures).toEqual([{
        machineId: MACHINE_ID,
        status: 200,
        reason: "the relay released no key grants for this machine",
        // Transient: unlike a refusal this ends by itself the moment a grant lands.
        permanent: false,
      }]);
      expect(seen.restored).toBe(0);
    });

    it("says so when every grant released is unusable", async () => {
      const seen = { failures: [] as unknown[], restored: 0, logs: [] as string[] };
      grants = [{ scope: "machine" } as unknown as KeyGrant];
      client = clientWith(seen);

      await client.connect();

      expect(seen.failures).toEqual([{
        machineId: MACHINE_ID, status: 200,
        reason: "the relay released 1 key grant(s), none of them usable for this machine",
        permanent: false,
      }]);
    });

    it("says so when the grants are not a list at all", async () => {
      const seen = { failures: [] as unknown[], restored: 0, logs: [] as string[] };
      // Iterating this threw *below* the parse guard, and every caller but `connect` voids the
      // call - so the shape the relay is least likely to send was the one that vanished entirely.
      grants = { grants: [] } as unknown as KeyGrant[];
      client = clientWith(seen);

      await client.connect();

      expect(seen.failures).toEqual([{
        machineId: MACHINE_ID, status: 200, reason: "the key grants were not a list", permanent: false,
      }]);
    });

    it("keeps the refusal standing when only a session was shared", async () => {
      const seen = { failures: [] as unknown[], restored: 0, logs: [] as string[] };
      keysStatus = 401;
      client = clientWith(seen);
      await client.connect();
      expect(seen.failures).toHaveLength(1);

      // A session shared with this user, pushed over the socket, while the *machine* is not: the
      // machine key is still absent, machine-scoped commands are still dropped, and the notice
      // saying so is still true. Announcing on any grant at all took it down anyway.
      const lateKey = generateSymmetricKey();
      serverSockets[0]!.emit("key.grant", { type: "key.grant", grant: grantFor("session", lateKey, "s-7") });

      // The session key really did install - traffic for *that* session decrypts...
      const events: unknown[] = [];
      client.onEvent((event) => events.push(event));
      const event = { type: "session.event", sessionId: "s-7", seq: 1, ts: new Date().toISOString(), event: { kind: "status", data: {} } };
      const sealed = secretboxSeal(JSON.stringify(event), lateKey);
      await vi.waitFor(async () => {
        serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-7", ...sealed });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(events.length).toBeGreaterThanOrEqual(1);
      });
      // ...and the machine notice is still up, because it is still true.
      expect(seen.restored).toBe(0);
    });
  });
});

/*
 * #203 §F. A revoked device used to reach every surface as `relay auth failed: 401`, the relay's
 * anonymous answer, so the app could only say "sign-in failed". The relay now answers a revoked
 * device's own key with 403 `device revoked`, and this is the seam that turns it into something a
 * caller can act on - and stop retrying.
 */
describe("relayAuthenticate refusals", () => {
  const RELAY = "https://relay.example:8443";
  const keys = generateSigningKeyPair();

  /** `raw` sends the body as written, so a test can hand the parser something that is not JSON. */
  function relay(verify: { status: number; body: unknown; raw?: boolean }): typeof fetch {
    return (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/auth/challenge")) {
        return new Response(JSON.stringify({ challengeId: "c-1", nonce: "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=" }), { status: 200 });
      }
      return new Response(verify.raw ? String(verify.body) : JSON.stringify(verify.body), { status: verify.status });
    }) as typeof fetch;
  }

  it.each([
    ["device revoked", "device-revoked", "this device was revoked on relay.example:8443"],
    ["account suspended", "account-suspended", "this account is suspended on relay.example:8443"],
  ] as const)("reads a 403 %j as a typed, terminal refusal", async (error, reason, message) => {
    const failure = await relayAuthenticate(RELAY, keys.publicKey, keys.secretKey, relay({ status: 403, body: { error } }))
      .then(() => undefined, (err: unknown) => err);
    expect(failure).toBeInstanceOf(RelayCredentialRefusedError);
    expect((failure as RelayCredentialRefusedError).reason).toBe(reason);
    expect((failure as RelayCredentialRefusedError).relayUrl).toBe(RELAY);
    expect((failure as Error).message).toBe(message);
  });

  it.each([
    [401, { error: "unauthorized" }],
    [403, { error: "forbidden" }],
    [403, "not json", true],
    [403, null],
    // Inherited names on a plain object: a bare lookup would find them and call this a refusal.
    [403, { error: "constructor" }],
    [403, { error: "toString" }],
    [500, {}],
  ])("keeps the old message for anything else (%i %j)", async (status, body, raw = false) => {
    const failure = await relayAuthenticate(RELAY, keys.publicKey, keys.secretKey, relay({ status, body, raw }))
      .then(() => undefined, (err: unknown) => err);
    expect(failure).not.toBeInstanceOf(RelayCredentialRefusedError);
    expect((failure as Error).message).toBe(`relay auth failed: ${status}`);
  });
});

describe("RelayTransportClient parallel grant and relay-key fetch", () => {
  const makeFakeSocket = () => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const onceHandlers = new Map<(...args: unknown[]) => void, (...args: unknown[]) => void>();
    const emitted: { ev: string; payload: unknown }[] = [];
    const emitLocal = (ev: string, ...args: unknown[]) => {
      for (const fn of [...(listeners.get(ev) ?? [])]) fn(...args);
    };
    return {
      emitted,
      on(ev: string, fn: (...args: unknown[]) => void) {
        let set = listeners.get(ev);
        if (!set) { set = new Set(); listeners.set(ev, set); }
        set.add(fn);
      },
      once(ev: string, fn: (...args: unknown[]) => void) {
        const wrapped = (...args: unknown[]) => {
          this.off(ev, fn);
          fn(...args);
        };
        onceHandlers.set(fn, wrapped);
        this.on(ev, wrapped);
      },
      off(ev: string, fn: (...args: unknown[]) => void) {
        listeners.get(ev)?.delete(onceHandlers.get(fn) ?? fn);
        onceHandlers.delete(fn);
      },
      emit(ev: string, payload: unknown, ack?: (reply: { ok: boolean }) => void) {
        emitted.push({ ev, payload });
        if (ev === "room" && ack) ack({ ok: true });
      },
      disconnect() { /* noop */ },
      triggerConnect() { emitLocal("connect"); },
    };
  };

  it("dispatches /relay-key in parallel before /keys resolves", async () => {
    const userKp = generateSigningKeyPair();
    const machineKp = generateSigningKeyPair();
    const machineKey = generateSymmetricKey();
    const sealed = boxSeal(machineKey, convertPublicKey(userKp.publicKey)!, convertSecretKey(machineKp.secretKey));
    const machineGrant = {
      scope: "machine" as const,
      machineId: "m-parallel",
      granteeUserId: "u-1",
      boxedKey: sealed.ciphertext,
      nonce: sealed.nonce,
      senderPublicKey: machineKp.publicKey,
    };
    const seenUrls: string[] = [];
    let releaseKeys!: (res: Response) => void;

    const exp = Math.floor(Date.now() / 1000) + 300;
    const jwt = `header.${btoa(JSON.stringify({ exp }))}.sig`;
    const fakeSocket = makeFakeSocket();
    const client = new RelayTransportClient({
      relayUrl: "https://relay.parallel.test",
      machineId: "m-parallel",
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      socketFactory: () => {
        queueMicrotask(() => fakeSocket.triggerConnect());
        return fakeSocket as unknown as RelaySocket;
      },
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.endsWith("/auth/challenge")) return Response.json({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) });
        if (url.endsWith("/auth/verify")) return Response.json({ token: jwt, principal: { kind: "user", id: "u-1" } });
        if (url.endsWith("/machines/m-parallel/keys")) {
          return new Promise<Response>((resolve) => { releaseKeys = resolve; });
        }
        if (url.endsWith("/machines/m-parallel/relay-key")) return Response.json({ held: false });
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });

    const connecting = client.connect();
    await vi.waitFor(() => {
      expect(seenUrls).toContain("https://relay.parallel.test/machines/m-parallel/keys");
      expect(seenUrls).toContain("https://relay.parallel.test/machines/m-parallel/relay-key");
    });
    // `/relay-key` was already dispatched while `/keys` was still unresolved.
    expect(seenUrls.indexOf("https://relay.parallel.test/machines/m-parallel/keys"))
      .toBeLessThan(seenUrls.indexOf("https://relay.parallel.test/machines/m-parallel/relay-key"));
    releaseKeys(Response.json([machineGrant]));
    await connecting;
    expect(client.send({ type: "project.list" })).toBe(true);
    await client.close();
  });

  it("never fetches /relay-key or accepts relay-sealed grants when allowRelayKey is false (#981)", async () => {
    const userKp = generateSigningKeyPair();
    const machineKp = generateSigningKeyPair();
    const relayKp = generateSigningKeyPair();
    const machineKey = generateSymmetricKey();
    const sealedByRelay = boxSeal(
      machineKey,
      convertPublicKey(userKp.publicKey)!,
      convertSecretKey(relayKp.secretKey),
    );
    const relayGrant = {
      machineId: "m-private",
      scope: "machine" as const,
      granteeUserId: "u-1",
      boxedKey: sealedByRelay.ciphertext,
      nonce: sealedByRelay.nonce,
      senderPublicKey: relayKp.publicKey,
    };
    const seenUrls: string[] = [];
    const exp = Math.floor(Date.now() / 1000) + 300;
    const jwt = `header.${btoa(JSON.stringify({ exp }))}.sig`;
    const fakeSocket = makeFakeSocket();
    const keyChanges: { machineId: string; pinned: string; offered: string }[] = [];

    const client = new RelayTransportClient({
      relayUrl: "https://relay.private.test",
      machineId: "m-private",
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      pinnedMachinePublicKey: machineKp.publicKey,
      allowRelayKey: false,
      onMachineKeyChanged: (change) => keyChanges.push(change),
      socketFactory: () => {
        queueMicrotask(() => fakeSocket.triggerConnect());
        return fakeSocket as unknown as RelaySocket;
      },
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.endsWith("/auth/challenge")) return Response.json({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) });
        if (url.endsWith("/auth/verify")) return Response.json({ token: jwt, principal: { kind: "user", id: "u-1" } });
        if (url.endsWith("/machines/m-private/keys")) return Response.json([relayGrant]);
        if (url.endsWith("/machines/m-private/relay-key")) return Response.json({ held: true, publicKey: relayKp.publicKey });
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });

    await client.connect();
    expect(seenUrls.some((u) => u.endsWith("/relay-key"))).toBe(false);
    // Relay-sealed grant was refused against the machine pin: no sealed frame leaves the socket.
    client.send({ type: "project.list" });
    await vi.waitFor(() => expect(keyChanges.length).toBeGreaterThanOrEqual(1));
    expect(fakeSocket.emitted.filter((e) => e.ev === "frame")).toHaveLength(0);
    expect(keyChanges[0]?.offered).toBe(relayKp.publicKey);
    await client.close();
  });

  it("refuses relay-sealed grants and never TOFU-pins the relay key on first use when allowRelayKey is false (#981)", async () => {
    const userKp = generateSigningKeyPair();
    const relayKp = generateSigningKeyPair();
    const machineKey = generateSymmetricKey();
    const sealedByRelay = boxSeal(
      machineKey,
      convertPublicKey(userKp.publicKey)!,
      convertSecretKey(relayKp.secretKey),
    );
    const relayGrant = {
      machineId: "m-private-unpinned",
      scope: "machine" as const,
      granteeUserId: "u-1",
      boxedKey: sealedByRelay.ciphertext,
      nonce: sealedByRelay.nonce,
      senderPublicKey: relayKp.publicKey,
    };
    const pins = new Map<string, string>();
    const pinStore = {
      get: (id: string) => pins.get(id),
      trust: (id: string, pk: string) => {
        const existing = pins.get(id);
        if (existing !== undefined) return existing;
        pins.set(id, pk);
        return pk;
      },
    };
    const exp = Math.floor(Date.now() / 1000) + 300;
    const jwt = `header.${btoa(JSON.stringify({ exp }))}.sig`;
    const fakeSocket = makeFakeSocket();

    const client = new RelayTransportClient({
      relayUrl: "https://relay.private.test",
      machineId: "m-private-unpinned",
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      machineKeyPins: pinStore,
      allowRelayKey: false,
      socketFactory: () => {
        queueMicrotask(() => fakeSocket.triggerConnect());
        return fakeSocket as unknown as RelaySocket;
      },
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/challenge")) return Response.json({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) });
        if (url.endsWith("/auth/verify")) return Response.json({ token: jwt, principal: { kind: "user", id: "u-1" } });
        if (url.endsWith("/machines/m-private-unpinned/keys")) return Response.json([relayGrant]);
        if (url.endsWith("/machines/m-private-unpinned/relay-key")) return Response.json({ held: true, publicKey: relayKp.publicKey });
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });

    await client.connect();
    client.send({ type: "project.list" });
    expect(pins.get("m-private-unpinned")).toBeUndefined();
    expect(fakeSocket.emitted.filter((e) => e.ev === "frame")).toHaveLength(0);
    await client.close();
  });
});
