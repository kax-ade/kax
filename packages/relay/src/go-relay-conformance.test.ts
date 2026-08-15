/**
 * The acceptance oracle for the **Go relay** (architecture §9): TypeScript clients, driving the
 * running Go server, asserting the verdicts `live-parity.test.ts` asserts against the TypeScript
 * one.
 *
 * ## Why this file and not more Go tests
 *
 * A Go relay that passes its own Go tests proves that one author's server agrees with the same
 * author's client about the same author's reading of the protocol document. Every misreading is
 * shared by both halves, so the suite is green precisely where it is wrong. What breaks that
 * circularity is a client written in the other language, from the other implementation, that the
 * *TypeScript* relay is already known to satisfy — so a divergence is a real divergence rather
 * than a difference of opinion. `RawWsClient` is that client: it is what `live-ws.test.ts` and
 * `live-parity.test.ts` drive the TypeScript relay with, written from `docs/relay-ws-protocol.md`
 * rather than from either server's helpers.
 *
 * ## How to run it
 *
 * ```sh
 * # from the repo root; needs Go on PATH (1.26.4 here) and nothing else
 * GO_RELAY_CONFORMANCE=1 pnpm --filter cadre-relay exec vitest run src/go-relay-conformance.test.ts
 *
 * # or point it at a binary you already built, skipping the ~20s `go build`
 * GO_RELAY_CONFORMANCE=1 CADRE_GO_RELAY_BIN=/path/to/cadre-relay \
 *   pnpm --filter cadre-relay exec vitest run src/go-relay-conformance.test.ts
 * ```
 *
 * Without `GO_RELAY_CONFORMANCE=1` every case below is **skipped**, so `pnpm --filter cadre-relay
 * test` is unaffected on a machine with no Go toolchain — the same gate `RELAY_BENCH` gives the
 * fan-out harness.
 *
 * ## What it does not cover, and why that is not hidden
 *
 * The Go relay serves a *slice*: handshake, rooms, and frame/signal forwarding. There is no
 * registry, no presence, no `key.grant`, no fence. So the parity suite's `events the relay pushes`
 * block has no counterpart here — not because it passes, but because the Go relay does not
 * implement it and says so. The cases below are exactly the in-scope ones, and the block comment
 * on each names the parity test it mirrors.
 *
 * The store is the Go relay's JSON authorization fixture rather than Postgres. That is a real
 * narrowing and it is deliberate: what this suite tests is the wire and the lattice, and routing
 * it through `prisma db push` into a throwaway database would put a Node toolchain, a
 * 19-migration history and `DATABASE_URL` in the loop — the last of which, on a development
 * machine, points at a live database. The SQL that reads the same lattice out of Postgres has its
 * own test against a real server (`packages/api/internal/relay/pgstore_test.go`), which is where
 * that half is proved.
 */
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RelayFrame, SignalMessage } from "@cadre/protocol";
import { RawWsClient } from "./raw-ws-client.js";
import { RELAY_WS_PATH } from "./ws-envelope.js";

const RUN = process.env["GO_RELAY_CONFORMANCE"] === "1";

/** The `iss` the Go relay pins and this file signs. Any string, as long as both use it. */
const ISSUER = "cadre-api-conformance";
const USER_AUDIENCE = "cadre-relay";
const MACHINE_AUDIENCE = "cadre-relay-uplink";
const KID = "conformance-1";

/**
 * The authorization data the Go relay is started against.
 *
 * Four principals, chosen so that every layer of the lattice the room path can reach is
 * exercised by a *different* user: the owner of a workspace-less machine, someone holding an
 * explicit share on it and nothing else, a viewer of the workspace the second machine belongs to,
 * and a stranger who is in nothing.
 */
const OWNER = "u-owner";
const SHAREE = "u-sharee";
const WORKSPACE_VIEWER = "u-viewer";
const STRANGER = "u-stranger";
const MACHINE = "m-1"; // owned by OWNER, in no workspace
const WORKSPACE_MACHINE = "m-2"; // in ws-1
const SESSION = "s-1"; // on MACHINE
const WORKSPACE_SESSION = "s-2"; // on WORKSPACE_MACHINE

const FIXTURE = {
  machines: [
    { id: MACHINE, ownerUserId: OWNER },
    { id: WORKSPACE_MACHINE, ownerUserId: OWNER, workspaceId: "ws-1" },
  ],
  sessions: [
    { id: SESSION, machineId: MACHINE },
    { id: WORKSPACE_SESSION, machineId: WORKSPACE_MACHINE },
  ],
  shares: [{ machineId: MACHINE, userId: SHAREE, role: "collaborator" }],
  workspaceMembers: [{ workspaceId: "ws-1", userId: WORKSPACE_VIEWER, role: "viewer" }],
};

const settle = (ms = 250): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, ms));

type GoRelay = {
  url: string;
  stop(): Promise<void>;
  /** Everything the process wrote to stderr, for a failure message worth reading. */
  log(): string;
};

/**
 * Build the Go relay (unless a binary was supplied) and start it on an arbitrary free port.
 *
 * The port is the relay's choice, not this file's: `CADRE_RELAY_ADDR=127.0.0.1:0` binds a free
 * one and the startup line reports which. Picking one here would mean racing whatever else on a
 * developer's machine happens to hold it — a failure mode this repo has already paid for once
 * with vite's 3100.
 */
const startGoRelay = async (jwksPath: string, fixturePath: string): Promise<GoRelay> => {
  const moduleDir = resolve(__dirname, "../../api");
  let binary = process.env["CADRE_GO_RELAY_BIN"];
  if (binary === undefined || binary.trim() === "") {
    binary = join(mkdtempSync(join(tmpdir(), "cadre-go-relay-")), process.platform === "win32" ? "relay.exe" : "relay");
    await promisify(execFile)("go", ["build", "-o", binary, "./cmd/cadre-relay"], { cwd: moduleDir });
  }

  // The child's environment is assembled, not inherited wholesale, and one deletion is the
  // reason: **vitest loads `packages/relay/.env` into `process.env`**, where `DATABASE_URL`
  // points at the live development database. The Go relay refuses to start with both a DSN and a
  // fixture configured — which is the check working — but inheriting it would also be one
  // mistake away from a relay reading a real database in a test run.
  const env = { ...process.env };
  delete env["DATABASE_URL"];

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
    url: `ws://${address}${RELAY_WS_PATH}`,
    log: () => stderr,
    stop: () =>
      new Promise<void>((done) => {
        child.once("exit", () => done());
        child.kill();
      }),
  };
};

describe.skipIf(!RUN)("the Go relay answers the protocol the TypeScript clients speak", () => {
  let relay: GoRelay;
  let sign: (kind: "user" | "machine", id: string) => Promise<string>;
  const clients: RawWsClient[] = [];

  /** Connect and complete the handshake. Fails the test if the relay refused. */
  const connect = async (kind: "user" | "machine", id: string): Promise<RawWsClient> => {
    const client = await RawWsClient.open(relay.url);
    clients.push(client);
    const refused = client.closed.then((close) => {
      throw new Error(`the relay refused ${kind}:${id} with close ${close.code}`);
    });
    await Promise.race([client.hello(await sign(kind, id), `h-${id}`), refused]);
    return client;
  };

  const sessionFrame = (ciphertext: string, machineId = MACHINE, sessionId = SESSION): RelayFrame => ({
    type: "relay.frame", scope: "session", machineId, sessionId, nonce: "n", ciphertext,
  });

  let counter = 0;
  const nextId = (): string => `r${++counter}`;

  beforeAll(async () => {
    const directory = mkdtempSync(join(tmpdir(), "cadre-go-relay-fixture-"));
    const jwksPath = join(directory, "jwks.json");
    const fixturePath = join(directory, "fixture.json");

    // An Ed25519 keypair minted here, published to the relay as a JWKS file. The Go relay
    // verifies **only** EdDSA — it is the endpoint of §4.1's transition, so it never learned the
    // HS256 the TypeScript relay still mints — which is why this file signs its own tokens
    // rather than borrowing `RelayAuth.issueToken`.
    const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
    const jwk = await exportJWK(publicKey);
    writeFileSync(jwksPath, JSON.stringify({ keys: [{ ...jwk, kid: KID, alg: "EdDSA", use: "sig" }] }));
    writeFileSync(fixturePath, JSON.stringify(FIXTURE));

    sign = (kind, id) =>
      new SignJWT({ kind })
        .setProtectedHeader({ alg: "EdDSA", kid: KID })
        .setSubject(id)
        .setIssuer(ISSUER)
        .setAudience(kind === "machine" ? MACHINE_AUDIENCE : USER_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);

    relay = await startGoRelay(jwksPath, fixturePath);
  }, 240_000);

  afterAll(async () => {
    for (const client of clients) client.close();
    clients.length = 0;
    await relay?.stop();
  });

  // --- handshake (mirrors parity's "authenticated handshake") ------------------------------

  it("accepts a token minted for the issuer it pins, for both kinds", async () => {
    const user = await connect("user", OWNER);
    expect(user).toBeDefined();
    const machine = await RawWsClient.open(relay.url);
    clients.push(machine);
    expect(await machine.hello(await sign("machine", MACHINE), "hm")).toEqual({
      kind: "machine", id: MACHINE,
    });
  });

  it("refuses a garbage token, and a tampered one, with the same close code", async () => {
    const valid = await sign("user", OWNER);
    for (const token of ["garbage", `${valid.slice(0, -4)}zzzz`]) {
      const client = await RawWsClient.open(relay.url);
      clients.push(client);
      client.send({ type: "hello", id: "h", data: { token } });
      expect((await client.closed).code).toBe(4401);
    }
  });

  // --- rooms (mirrors parity's "room join and leave") ---------------------------------------

  it("lets the owner in and denies a stranger, uniformly", async () => {
    const owner = await connect("user", OWNER);
    expect(await owner.room({ type: "machine.join", machineId: MACHINE }, nextId())).toEqual({ ok: true });
    expect(await owner.room({ type: "session.join", sessionId: SESSION }, nextId())).toEqual({ ok: true });
    expect(await owner.room({ type: "session.join", sessionId: "nope" }, nextId())).toEqual({ ok: false });
    expect(await owner.room({ type: "bogus" }, nextId())).toEqual({ ok: false });

    const stranger = await connect("user", STRANGER);
    expect(await stranger.room({ type: "machine.join", machineId: MACHINE }, nextId())).toEqual({ ok: false });
    expect(await stranger.room({ type: "session.join", sessionId: SESSION }, nextId())).toEqual({ ok: false });
    // A machine that does not exist is indistinguishable from one this user may not see.
    expect(await stranger.room({ type: "machine.join", machineId: "m-nope" }, nextId())).toEqual({ ok: false });
  });

  it("admits a workspace viewer", async () => {
    const viewer = await connect("user", WORKSPACE_VIEWER);
    expect(await viewer.room({ type: "machine.join", machineId: WORKSPACE_MACHINE }, nextId())).toEqual({ ok: true });
    expect(await viewer.room({ type: "session.join", sessionId: WORKSPACE_SESSION }, nextId())).toEqual({ ok: true });
    // ...and only that workspace's machine: the share layer and the workspace layer are
    // separate, and membership of one workspace is not sight of everything.
    expect(await viewer.room({ type: "machine.join", machineId: MACHINE }, nextId())).toEqual({ ok: false });
  });

  it("admits a direct share held by someone in no workspace", async () => {
    const sharee = await connect("user", SHAREE);
    expect(await sharee.room({ type: "machine.join", machineId: MACHINE }, nextId())).toEqual({ ok: true });
    expect(await sharee.room({ type: "machine.join", machineId: WORKSPACE_MACHINE }, nextId())).toEqual({ ok: false });
  });

  it("answers a machine principal's room request instead of leaving it pending", async () => {
    const machine = await connect("machine", MACHINE);
    expect(await machine.room({ type: "machine.join", machineId: MACHINE }, nextId())).toEqual({ ok: false });
  });

  it("leaves a session it joined, and stops receiving its frames", async () => {
    const owner = await connect("user", OWNER);
    expect(await owner.room({ type: "session.join", sessionId: SESSION }, nextId())).toEqual({ ok: true });
    expect(await owner.room({ type: "session.leave", sessionId: SESSION }, nextId())).toEqual({ ok: true });

    const machine = await connect("machine", MACHINE);
    machine.send({ type: "frame", data: sessionFrame("after-leave") });
    await settle();
    expect(owner.received.filter((message) => message.type === "frame")).toEqual([]);
  });

  // --- forwarding (mirrors parity's "frame forwarding" and "signal") -------------------------

  it("carries a client frame to the uplink only once the client is in the room, stamped", async () => {
    const machine = await connect("machine", MACHINE);
    const owner = await connect("user", OWNER);

    owner.send({ type: "frame", data: sessionFrame("too-early") });
    await settle();
    expect(machine.received.filter((message) => message.type === "frame")).toEqual([]);

    await owner.room({ type: "session.join", sessionId: SESSION }, nextId());
    owner.send({
      type: "frame",
      // Both are supplied by the client and neither may survive.
      data: { ...sessionFrame("ct"), senderUserId: "u-lies", targetUserId: STRANGER },
    });

    const delivered = (await machine.next<RelayFrame>("frame")).data;
    expect(delivered.ciphertext).toBe("ct");
    expect(delivered.senderUserId).toBe(OWNER);
    expect(delivered.targetUserId).toBeUndefined();
  });

  it("carries a machine frame to the room and to nobody else", async () => {
    const machine = await connect("machine", MACHINE);
    const owner = await connect("user", OWNER);
    await owner.room({ type: "session.join", sessionId: SESSION }, nextId());
    const stranger = await connect("user", STRANGER);

    machine.send({ type: "frame", data: sessionFrame("ct") });
    expect((await owner.next<RelayFrame>("frame")).data.ciphertext).toBe("ct");
    await settle();
    expect(stranger.received.filter((message) => message.type === "frame")).toEqual([]);
  });

  it("drops a machine frame that claims another machine", async () => {
    const machine = await connect("machine", MACHINE);
    const owner = await connect("user", OWNER);
    await owner.room({ type: "machine.join", machineId: MACHINE }, nextId());

    machine.send({
      type: "frame",
      data: { type: "relay.frame", scope: "machine", machineId: WORKSPACE_MACHINE, nonce: "n", ciphertext: "ct" },
    });
    await settle();
    expect(owner.received.filter((message) => message.type === "frame")).toEqual([]);
  });

  it("drops a malformed frame without disturbing the connection", async () => {
    const machine = await connect("machine", MACHINE);
    const owner = await connect("user", OWNER);
    await owner.room({ type: "session.join", sessionId: SESSION }, nextId());

    owner.send({ type: "frame", data: { not: "a frame" } });
    // A session-scoped frame with no session id: the schema's refinement. Without it this
    // routes to the room named `session:`, which every such frame would share.
    owner.send({ type: "frame", data: { type: "relay.frame", scope: "session", machineId: MACHINE, nonce: "n", ciphertext: "c" } });
    await settle();
    expect(machine.received.filter((message) => message.type === "frame")).toEqual([]);

    owner.send({ type: "frame", data: sessionFrame("still-works") });
    expect((await machine.next<RelayFrame>("frame")).data.ciphertext).toBe("still-works");
  });

  it("reaches the uplink with a signal only from inside the machine room, and answers the offerer alone", async () => {
    const machine = await connect("machine", MACHINE);
    const owner = await connect("user", OWNER);
    const stranger = await connect("user", STRANGER);
    const offer: SignalMessage = {
      type: "relay.signal", machineId: MACHINE, peerId: "p-1", body: { kind: "offer", sdp: "v=0" },
    };

    owner.send({ type: "signal", data: offer });
    await settle();
    expect(machine.received.filter((message) => message.type === "signal")).toEqual([]);

    await owner.room({ type: "machine.join", machineId: MACHINE }, nextId());
    owner.send({ type: "signal", data: offer });
    expect((await machine.next<SignalMessage>("signal")).data.senderUserId).toBe(OWNER);

    machine.send({
      type: "signal",
      data: {
        type: "relay.signal", machineId: MACHINE, peerId: "p-1", targetUserId: OWNER,
        body: { kind: "answer", sdp: "v=0" },
      } satisfies SignalMessage,
    });
    expect((await owner.next<SignalMessage>("signal")).data.body.kind).toBe("answer");
    await settle();
    expect(stranger.received.filter((message) => message.type === "signal")).toEqual([]);
  });

  // --- the envelope rules themselves (§2) ---------------------------------------------------

  it("ignores a malformed envelope and an unknown type without closing", async () => {
    const owner = await connect("user", OWNER);
    owner.sendRaw("not json");
    owner.sendRaw("[1,2]");
    owner.sendRaw(JSON.stringify({ no: "type" }));
    owner.send({ type: "a-type-from-a-newer-relay", data: { anything: true } });
    // A second hello is ignored too: identity is fixed at the handshake.
    owner.send({ type: "hello", id: "h2", data: { token: await sign("user", STRANGER) } });

    expect(await owner.room({ type: "machine.join", machineId: MACHINE }, nextId())).toEqual({ ok: true });
  });

  it("refuses a binary message with the protocol close code", async () => {
    const owner = await connect("user", OWNER);
    owner.sendRaw(new Uint8Array([1, 2, 3]));
    expect((await owner.closed).code).toBe(4400);
  });

  it("closes a connection whose first message is not a hello", async () => {
    const client = await RawWsClient.open(relay.url);
    clients.push(client);
    client.send({ type: "room", id: "1", data: { type: "machine.join", machineId: MACHINE } });
    expect((await client.closed).code).toBe(4400);
  });

  it("processes a room request with no correlation id, and does not answer it", async () => {
    const machine = await connect("machine", MACHINE);
    const owner = await connect("user", OWNER);

    owner.send({ type: "room", data: { type: "session.join", sessionId: SESSION } });
    await settle();
    expect(owner.received.filter((message) => message.type === "ack")).toEqual([]);

    // ...and yet the join took effect, which is the half that proves it was processed.
    machine.send({ type: "frame", data: sessionFrame("uncorrelated-join") });
    expect((await owner.next<RelayFrame>("frame")).data.ciphertext).toBe("uncorrelated-join");
  });
});
