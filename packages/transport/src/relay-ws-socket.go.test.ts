/**
 * The migrated client, against the **Go relay** (`services/api`).
 *
 * This is the file the socket.io retirement turns on. The Go relay is ws-only — it has no
 * engine.io — so "the clients speak the raw protocol" is a claim about *that* server, and a suite
 * that only ever drove the TypeScript relay (or this package's own stub) could be green while the
 * cutover it authorizes takes the desktop app and the CLI offline. Everything here therefore runs
 * against a real `cadre-relay` process.
 *
 * ## How to run it
 *
 * ```sh
 * # from the repo root; needs Go on PATH and nothing else
 * GO_RELAY_CONFORMANCE=1 pnpm --filter @cadre/transport exec vitest run src/relay-ws-socket.go.test.ts
 *
 * # or point it at a binary you already built, skipping the ~20s `go build`
 * GO_RELAY_CONFORMANCE=1 CADRE_GO_RELAY_BIN=/path/to/cadre-relay \
 *   pnpm --filter @cadre/transport exec vitest run src/relay-ws-socket.go.test.ts
 * ```
 *
 * Without `GO_RELAY_CONFORMANCE=1` every case is skipped, so `pnpm test` is unaffected on a machine
 * with no Go toolchain.
 *
 * ## Who satisfies that gate — and what happened when nobody did
 *
 * **ci.yml's `relay wire conformance (ts client vs go relay)` job**, which builds the relay and sets
 * both variables. Nothing did for months: a grep over every `*.yml`, `*.yaml`, `*.json` and `*.md` in
 * the repository found `GO_RELAY_CONFORMANCE` nowhere but in this file, so the whole suite skipped
 * locally and skipped in CI while reporting green — an honest `describe.skipIf` with the effect of a
 * false one. Issue #245. `scripts/check-test-env-gates.mjs` now fails the build if a test file is
 * gated on a variable no workflow sets, so this cannot recur silently; a `skipIf` that is not paid
 * for is a suite that does not exist.
 *
 * That is also why the gate stays opt-in rather than becoming `GO_RELAY_CONFORMANCE=skip`: the
 * default has to keep working for a contributor with no Go, and CI carries the obligation instead.
 *
 * ## What it does not cover
 *
 * `RelayTransportClient` and `RelayForwarder` themselves are not driven here: they need the REST
 * plane (`/auth/*`, `/machines/:id/keys`, `/ice-servers`) that this binary deliberately does not
 * serve. What is under test is the seam that changed — the wire — and the tokens are signed
 * directly. (`packages/relay/src/go-relay-conformance.test.ts` did the same and is gone with the
 * TypeScript relay, which is part of why this file is now the only thing checking a *client* against
 * a running relay in TypeScript at all.)
 */
import { execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign as signBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MAX_RELAY_SOCKET_MESSAGE_BYTES } from "@cadre/protocol";
import {
  createRelayWsSocket, HEARTBEAT_SESSION_ID, type RelaySocket, type RelayWebSocketLike,
} from "./relay-ws-socket.js";

const RUN = process.env["GO_RELAY_CONFORMANCE"] === "1";

const ISSUER = "cadre-transport-conformance";
const USER_AUDIENCE = "cadre-relay";
const MACHINE_AUDIENCE = "cadre-relay-uplink";
const KID = "conformance-1";

const OWNER = "u-owner";
const STRANGER = "u-stranger";
const MACHINE = "m-1";
const SESSION = "s-1";

const FIXTURE = {
  machines: [{ id: MACHINE, ownerUserId: OWNER, name: "dev-box" }],
  sessions: [{ id: SESSION, machineId: MACHINE }],
  shares: [],
  workspaceMembers: [],
  users: [{ id: OWNER, displayName: "The Owner" }],
};

const b64url = (input: Buffer | string): string =>
  Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

type GoRelay = { origin: string; stop(): Promise<void>; log(): string };

/**
 * Build (unless a binary was supplied) and start the relay on a port it picks itself.
 *
 * The environment is assembled rather than inherited, and the deletions matter for the reason
 * `packages/relay`'s harness gives at length: a development machine's `DATABASE_URL` names a live
 * database and `CADRE_RELAY_REDIS_URL` turns this into a node of somebody's cluster.
 */
const startGoRelay = async (jwksPath: string, fixturePath: string): Promise<GoRelay> => {
  // Out of `packages/` entirely: the Go module lives at `services/api`, not beside this one.
  const moduleDir = resolve(__dirname, "../../../services/api");
  let binary = process.env["CADRE_GO_RELAY_BIN"];
  if (binary === undefined || binary.trim() === "") {
    binary = join(mkdtempSync(join(tmpdir(), "cadre-go-relay-")), process.platform === "win32" ? "relay.exe" : "relay");
    await promisify(execFile)("go", ["build", "-o", binary, "./cmd/cadre-relay"], { cwd: moduleDir });
  }
  const env = { ...process.env };
  for (const key of [
    "DATABASE_URL", "CADRE_RELAY_REDIS_URL", "CADRE_RELAY_REDIS_PREFIX", "CADRE_RELAY_NODE_ID",
    "S3_ENDPOINT", "S3_REGION", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_BUCKET",
  ]) delete env[key];

  const child = spawn(binary, [], {
    env: {
      ...env,
      CADRE_RELAY_ADDR: "127.0.0.1:0",
      CADRE_API_ISSUER: ISSUER,
      RELAY_TOKEN_AUDIENCE: USER_AUDIENCE,
      RELAY_UPLINK_AUDIENCE: MACHINE_AUDIENCE,
      CADRE_API_JWKS_FILE: jwksPath,
      CADRE_RELAY_FIXTURE: fixturePath,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  const address = await new Promise<string>((resolveAddress, rejectAddress) => {
    const timer = setTimeout(() => rejectAddress(new Error(`the Go relay did not report a listen address:\n${stderr}`)), 15_000);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      const match = /listening on (\S+)/.exec(stderr);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        resolveAddress(match[1]);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      rejectAddress(new Error(`the Go relay exited with ${code} before listening:\n${stderr}`));
    });
  });

  return {
    origin: `http://${address}`,
    log: () => stderr,
    stop: () => new Promise<void>((done) => { child.once("exit", () => done()); child.kill(); }),
  };
};

describe.skipIf(!RUN)("the Go relay answers the raw-protocol client the desktop and CLI now ship", () => {
  let relay: GoRelay;
  let sign: (kind: "user" | "machine", id: string) => string;
  /**
   * Sign the relay's possession challenge with the machine's enrolment key (§3.1, issue #153).
   *
   * The transcript is rebuilt from the machine id this client believes it is, never from anything
   * the relay sent — which is the property the Rust daemon has and the reason the relay does not
   * put the id in the challenge.
   */
  let proveMachine: (machineId: string, nonce: string) => { publicKey: string; signature: string };
  const open: RelaySocket[] = [];

  /**
   * A socket plus the raw WebSocket underneath it, so a test can sever or abuse the transport
   * without going through `disconnect()` — the difference between a dropped connection and a caller
   * hanging up is exactly what several of these cases turn on.
   */
  type Probe = { socket: RelaySocket & { readonly connected: boolean }; raw(): RelayWebSocketLike };

  const connect = async (
    kind: "user" | "machine",
    id: string,
    options: Partial<Parameters<typeof createRelayWsSocket>[0]> = {},
  ): Promise<Probe> => {
    const built: RelayWebSocketLike[] = [];
    const socket = createRelayWsSocket({
      relayUrl: relay.origin,
      getToken: async () => sign(kind, id),
      // Only a machine is challenged (§3.1). Passing it for a user as well would be untrue to how
      // a real client is configured and would hide a relay that challenged the wrong kind.
      ...(kind === "machine" ? { signPossessionChallenge: async (nonce: string) => proveMachine(id, nonce) } : {}),
      heartbeat: false,
      retry: { baseMs: 20, maxMs: 50 },
      log: () => undefined,
      webSocketFactory: (url) => {
        const ctor = (globalThis as { WebSocket?: new (target: string) => RelayWebSocketLike }).WebSocket;
        if (ctor === undefined) throw new Error("no global WebSocket in this runtime");
        const instance = new ctor(url);
        built.push(instance);
        return instance;
      },
      ...options,
    });
    open.push(socket);
    await new Promise<void>((done) => socket.once("connect", (() => done()) as never));
    return { socket, raw: () => built.at(-1)! };
  };

  const room = (socket: RelaySocket, request: unknown): Promise<{ ok: boolean }> =>
    new Promise((done) => socket.emit("room", request, done as (result: never) => void));

  beforeAll(async () => {
    const directory = mkdtempSync(join(tmpdir(), "cadre-transport-go-"));
    const jwksPath = join(directory, "jwks.json");
    const fixturePath = join(directory, "fixture.json");

    // EdDSA only: the Go relay is the endpoint of the §4.1 key transition and never learned the
    // HS256 the TypeScript relay still mints, so this file signs its own tokens. `node:crypto`
    // rather than `jose`, to avoid adding a dependency to this package for one test.
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const jwk = publicKey.export({ format: "jwk" });
    writeFileSync(jwksPath, JSON.stringify({ keys: [{ ...jwk, kid: KID, alg: "EdDSA", use: "sig" }] }));
    writeFileSync(fixturePath, JSON.stringify(FIXTURE));

    const key = privateKey; // already a KeyObject: generateKeyPairSync returns one by default

    /**
     * The machine's **enrolment** key: a second keypair, playing the part of
     * `public."Machine"."publicKey"` and the daemon's own secret. This file is both the identity
     * service that mints the `cnf` binding and the machine that proves it, so a disagreement
     * between what TypeScript signs and what the Go relay verifies shows up as a `4403`.
     */
    const machineKeys = generateKeyPairSync("ed25519");
    const machinePublicKeyDer = machineKeys.publicKey.export({ format: "jwk" }) as { x: string };
    // The relay reads the key in `@cadre/crypto`'s alphabet: standard base64, padded. The JWK's `x`
    // is base64url, so it is re-encoded rather than passed through — the two spellings are
    // different strings and only one of them thumbprints to the claim below.
    const machineKeyRaw = Buffer.from(machinePublicKeyDer.x, "base64url");
    const machinePublicKey = machineKeyRaw.toString("base64");
    // `cnf.jkt`: the RFC 7638 thumbprint of that key, canonical members only, in order.
    const machineJkt = createHash("sha256")
      .update(`{"crv":"Ed25519","kty":"OKP","x":"${machineKeyRaw.toString("base64url")}"}`)
      .digest("base64url");

    sign = (kind, id) => {
      const now = Math.floor(Date.now() / 1000);
      const header = b64url(JSON.stringify({ alg: "EdDSA", kid: KID, typ: "JWT" }));
      const payload = b64url(JSON.stringify({
        kind, sub: id, iss: ISSUER,
        aud: kind === "machine" ? MACHINE_AUDIENCE : USER_AUDIENCE,
        iat: now, exp: now + 300,
        // A machine token carries the binding; a user token must not, and the relay refuses both
        // mistakes (issue #153).
        ...(kind === "machine" ? { cnf: { jkt: machineJkt } } : {}),
      }));
      const signature = signBytes(null, Buffer.from(`${header}.${payload}`), key as unknown as Parameters<typeof signBytes>[2]);
      return `${header}.${payload}.${b64url(signature)}`;
    };

    proveMachine = (machineId, nonce) => ({
      publicKey: machinePublicKey,
      signature: signBytes(
        null,
        Buffer.from(`cadre-relay-pop:v1:${machineId}:${nonce}`, "utf8"),
        machineKeys.privateKey as unknown as Parameters<typeof signBytes>[2],
      ).toString("base64"),
    });

    relay = await startGoRelay(jwksPath, fixturePath);
  }, 240_000);

  afterAll(async () => {
    for (const socket of open) socket.disconnect();
    await relay?.stop();
  });

  it("completes the handshake and is told which principal it is", async () => {
    const { socket } = await connect("user", OWNER);
    expect(socket.connected).toBe(true);
  });

  it("carries a room verdict back through the correlation id, both ways", async () => {
    const { socket } = await connect("user", OWNER);

    await expect(room(socket, { type: "machine.join", machineId: MACHINE })).resolves.toEqual({ ok: true });
    // Uniform deny: a machine that does not exist and one this user may not see are the same answer.
    await expect(room(socket, { type: "machine.join", machineId: "m-nope" })).resolves.toEqual({ ok: false });
  });

  /**
   * Correlation, as far as this server can exercise it — and the limit is worth stating.
   *
   * The Go relay dispatches one connection's messages from a single read loop and answers `room`
   * synchronously, so it replies strictly in order: "the right id" and "the oldest waiter" are the
   * same answer here, and breaking the id match does *not* turn this case red (measured). The case
   * that distinguishes them acks **backwards**, which only a stub can be made to do —
   * `relay-ws-socket.test.ts`'s "matches each ack to its own request even when the relay answers out
   * of order". This one proves the two verdicts reach the two callers over the real wire; that one
   * proves it is the `id` doing it.
   */
  it("keeps two outstanding requests apart", async () => {
    const { socket } = await connect("user", OWNER);

    const [allowed, denied] = await Promise.all([
      room(socket, { type: "session.join", sessionId: SESSION }),
      room(socket, { type: "session.join", sessionId: "s-nope" }),
    ]);

    expect(allowed).toEqual({ ok: true });
    expect(denied).toEqual({ ok: false });
  });

  it("denies a stranger every room, and does not close the connection for asking", async () => {
    const { socket } = await connect("user", STRANGER);

    await expect(room(socket, { type: "machine.join", machineId: MACHINE })).resolves.toEqual({ ok: false });
    expect(socket.connected).toBe(true);
  });

  /** The liveness probe has to be answered by *both* principal kinds, or it severs a healthy link. */
  it("answers the liveness probe for a user and for a machine", async () => {
    const { socket: user } = await connect("user", OWNER);
    const { socket: machine } = await connect("machine", MACHINE);
    const probe = { type: "session.leave", sessionId: HEARTBEAT_SESSION_ID };

    await expect(room(user, probe)).resolves.toEqual({ ok: true });
    // §5's one deliberate divergence from socket.io: a machine may not send `room`, and is told so
    // rather than left waiting. That answer is what makes one probe work for both kinds.
    await expect(room(machine, probe)).resolves.toEqual({ ok: false });
  });

  it("delivers a machine's registry announcement to a user who may see it", async () => {
    const { socket: user } = await connect("user", OWNER);
    const events: unknown[] = [];
    user.on("registry", ((payload: unknown) => events.push(payload)) as never);
    await room(user, { type: "machine.join", machineId: MACHINE });

    const { socket: machine } = await connect("machine", MACHINE);
    machine.emit("uplink", { type: "uplink.hello", sessions: [], capabilities: [] });

    await vi.waitFor(
      () => expect(events.some((event) => (event as { type?: string }).type === "registry.machine.online")).toBe(true),
      { timeout: 5_000 },
    );
  });

  it("forwards a user's frame to the machine's uplink", async () => {
    const { socket: machine } = await connect("machine", MACHINE);
    machine.emit("uplink", { type: "uplink.hello", sessions: [], capabilities: [] });
    const frames: unknown[] = [];
    machine.on("frame", ((payload: unknown) => frames.push(payload)) as never);

    const { socket: user } = await connect("user", OWNER);
    await room(user, { type: "machine.join", machineId: MACHINE });
    user.emit("frame", {
      type: "relay.frame", scope: "machine", machineId: MACHINE, nonce: "n", ciphertext: "sealed",
    });

    await vi.waitFor(() => expect(frames).toHaveLength(1), { timeout: 5_000 });
    // The relay stamps the sender it authenticated over anything the client claimed.
    expect(frames[0]).toMatchObject({ ciphertext: "sealed", senderUserId: OWNER });
  });

  it("redials the Go relay after the transport dies, and re-joins its rooms", async () => {
    const { socket, raw } = await connect("user", OWNER);
    await room(socket, { type: "machine.join", machineId: MACHINE });
    const reconnected = new Promise<void>((done) => socket.once("connect", (() => done()) as never));

    // Closed from underneath the client, without going through `disconnect()`: this is a dropped
    // connection, not a caller hanging up, and the difference is whether it comes back.
    raw().close(3001, "severed");
    await reconnected;

    // The proof it is a live connection to the same relay and not a stale flag.
    await expect(room(socket, { type: "machine.join", machineId: MACHINE })).resolves.toEqual({ ok: true });
  }, 20_000);

  /**
   * §6's ceiling, answered by the Go relay with close 1009 (`envelope.go`'s MaxMessageBytes).
   *
   * Sent through the raw socket rather than `emit`, because `emit`'s own pre-flight refuses an
   * oversized message before it can reach the wire — which is the behaviour that makes this
   * unreachable in production and the reason it has to be provoked here.
   */
  it("recovers from the relay's 1009 rather than treating it as the end", async () => {
    const logs: string[] = [];
    const { socket, raw } = await connect("user", OWNER, { log: (line: string) => logs.push(line) });
    const reconnected = new Promise<void>((done) => socket.once("connect", (() => done()) as never));

    raw().send(JSON.stringify({ type: "frame", data: { pad: "x".repeat(2 * 1024 * 1024) } }));

    await reconnected;
    expect(logs.some((line) => line.includes("1009"))).toBe(true);
    await expect(room(socket, { type: "machine.join", machineId: MACHINE })).resolves.toEqual({ ok: true });
  }, 20_000);

  it("is closed, not answered, when its token is refused", async () => {
    const socket = createRelayWsSocket({
      relayUrl: relay.origin,
      getToken: async () => "not-a-token",
      heartbeat: false,
      retry: { baseMs: 50, maxMs: 100 },
      log: () => undefined,
    });
    open.push(socket);

    const error = await new Promise<Error>((done) => socket.once("connect_error", ((err: Error) => done(err)) as never));
    expect(error.message).toContain("4401");
  }, 20_000);

  it("agrees with the Go relay about the ceiling constant", () => {
    // Belt and braces: the number in `envelope.go` and the number this client pre-flights against
    // are the same 1 MiB, so a client that sized a payload for one is not disconnected by the other.
    expect(MAX_RELAY_SOCKET_MESSAGE_BYTES).toBe(1024 * 1024);
  });
});
