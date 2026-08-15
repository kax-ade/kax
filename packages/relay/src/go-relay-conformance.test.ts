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
 *
 * # the revocation block additionally needs a Postgres it may CREATE DATABASE on. It never
 * # writes to the database this names; see that block's comment.
 * GO_RELAY_CONFORMANCE=1 DATABASE_URL='postgresql://cadre:<pw>@127.0.0.1:15433/cadre' \
 *   pnpm --filter cadre-relay exec vitest run src/go-relay-conformance.test.ts
 * ```
 *
 * Without `GO_RELAY_CONFORMANCE=1` every case below is **skipped**, so `pnpm --filter cadre-relay
 * test` is unaffected on a machine with no Go toolchain — the same gate `RELAY_BENCH` gives the
 * fan-out harness.
 *
 * ## What it does not cover, and why that is not hidden
 *
 * The Go relay serves a *slice*. What it does **not** serve, and what therefore has no counterpart
 * here: the archive control plane, every REST route but `/health`, and the `share`/`org`/
 * `session.fork` bridges. What it *does* serve is the wire, the lattice, revocation, visibility
 * re-derivation, and — since the registry landed — the whole of a machine's uplink: sessions,
 * machine and user liveness, presence, F1's writer fence, and `key.grant`. Those have their own
 * blocks below.
 *
 * The store is the Go relay's JSON authorization fixture rather than Postgres. That is a real
 * narrowing and it is deliberate: what this suite tests is the wire and the lattice, and routing
 * it through `prisma db push` into a throwaway database would put a Node toolchain, a
 * 19-migration history and `DATABASE_URL` in the loop — the last of which, on a development
 * machine, points at a live database. The SQL that reads the same lattice out of Postgres has its
 * own test against a real server (`packages/api/internal/relay/pgstore_test.go`), which is where
 * that half is proved.
 *
 * The exceptions are the two blocks at the bottom of this file, which cannot use a fixture. §4.3's
 * floor and the outbox that triggers the disconnect are database state, and there is nothing to
 * fake them with that would prove anything; and **visibility re-derivation** has to change the
 * lattice underneath a live socket, which a document read from disk at startup cannot do. Each
 * creates its own throwaway `cadre_api_test_*` database, migrates `cadre-api`'s schema into it from
 * the real migration files — the visibility one additionally pushes `prisma/schema.prisma` into
 * `public` — and skips entirely when `DATABASE_URL` is unset, the same posture and the same safety
 * rule as `packages/api/internal/dbtest`. Their comments say why the exceptions are worth it.
 */
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type {
  MachineFencedEvent, MachineInfo, PresenceViewer, RegistrySession, RelayFrame, RelayViewerLeft, SignalMessage,
} from "@cadre/protocol";
import { RawWsClient } from "./raw-ws-client.js";
import { RELAY_WS_PATH } from "./ws-envelope.js";

const RUN = process.env["GO_RELAY_CONFORMANCE"] === "1";

/** The `presence` event's payload. Not a protocol export; spelled here as a client would read it. */
type PresenceEvent = { type: "presence"; sessionId: string; viewers: PresenceViewer[] };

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
    // `name` and `lastSeenAt` are what `MachineInfo` carries, and the registry block below asserts
    // both reach a client unchanged. They are optional in the fixture schema, so the lattice cases
    // above are unaffected by their presence.
    { id: MACHINE, ownerUserId: OWNER, name: "dev-box", lastSeenAt: "2026-08-15T10:00:00Z" },
    { id: WORKSPACE_MACHINE, ownerUserId: OWNER, workspaceId: "ws-1", name: "ws-box" },
  ],
  sessions: [
    { id: SESSION, machineId: MACHINE },
    { id: WORKSPACE_SESSION, machineId: WORKSPACE_MACHINE },
  ],
  shares: [{ machineId: MACHINE, userId: SHAREE, role: "collaborator" }],
  workspaceMembers: [{ workspaceId: "ws-1", userId: WORKSPACE_VIEWER, role: "viewer" }],
  users: [{ id: OWNER, displayName: "The Owner" }],
};

const settle = (ms = 250): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, ms));

type GoRelay = {
  url: string;
  /** `http://host:port`, for the one route this binary serves that is not the WebSocket ingress. */
  origin: string;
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
const startGoRelay = async (jwksPath: string, fixturePath: string, extraEnv: Record<string, string> = {}): Promise<GoRelay> => {
  const moduleDir = resolve(__dirname, "../../api");
  let binary = process.env["CADRE_GO_RELAY_BIN"];
  if (binary === undefined || binary.trim() === "") {
    binary = join(mkdtempSync(join(tmpdir(), "cadre-go-relay-")), process.platform === "win32" ? "relay.exe" : "relay");
    await promisify(execFile)("go", ["build", "-o", binary, "./cmd/cadre-relay"], { cwd: moduleDir });
  }

  // The child's environment is assembled, not inherited wholesale, and one deletion is the
  // reason: `DATABASE_URL` must never reach a relay this file starts. On a development machine it
  // names the live `cadre` database, and the revocation block below *requires* it to be exported
  // — so every child spawned during that run would otherwise inherit it and use it as its
  // authorization store. The Go relay refuses to start with both a DSN and a fixture configured,
  // which is the check working, but a refusal at boot is a worse place to learn this than a
  // deletion here.
  //
  // The floor's database is passed separately, through `CADRE_RELAY_EPOCH_URL`, and it is always
  // a freshly created throwaway.
  const env = { ...process.env };
  delete env["DATABASE_URL"];
  // And the same deletion for the same reason, one variable later: `CADRE_RELAY_REDIS_URL` turns a
  // relay into a *node of a cluster*, and the multi-node block below requires it to be exported —
  // so without this every relay this file starts would join one cluster under one key prefix.
  // The symptom is not a refusal but something far worse to debug: machine liveness is shared, so
  // the second relay to see a machine's uplink correctly declines to announce it online again, and
  // half the single-node registry cases hang waiting for an event that another test's process
  // already accounted for. Measured, not hypothesised. Cluster mode arrives through `extraEnv`
  // alone, which is the multi-node block and nothing else.
  delete env["CADRE_RELAY_REDIS_URL"];
  delete env["CADRE_RELAY_REDIS_PREFIX"];
  delete env["CADRE_RELAY_NODE_ID"];
  // And the archive plane's object store, for a third variant of the same reason. The archive
  // block below requires `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` to be exported, and it
  // supplies `S3_BUCKET` itself — so without these deletions every *other* relay this file starts
  // inherits two thirds of an S3 configuration and refuses to boot with "archive storage is partly
  // configured". That refusal is the relay working (a one-line typo used to turn archiving off in
  // silence), and it is not something to route around by relaxing the check; the object store,
  // like the DSN and the Redis URL, arrives through `extraEnv` alone.
  delete env["S3_ENDPOINT"];
  delete env["S3_REGION"];
  delete env["S3_ACCESS_KEY_ID"];
  delete env["S3_SECRET_ACCESS_KEY"];
  delete env["S3_BUCKET"];

  const child = spawn(binary, [], {
    env: {
      ...env,
      CADRE_RELAY_ADDR: "127.0.0.1:0",
      CADRE_API_ISSUER: ISSUER,
      RELAY_TOKEN_AUDIENCE: USER_AUDIENCE,
      RELAY_UPLINK_AUDIENCE: MACHINE_AUDIENCE,
      CADRE_API_JWKS_FILE: jwksPath,
      // An empty `fixturePath` starts the relay against a *Postgres* lattice instead, which the
      // visibility block below needs and nothing else does: `CADRE_RELAY_FIXTURE` and
      // `DATABASE_URL` are mutually exclusive, and that check is the relay working rather than
      // something to route around. The deletion above still stands — the DSN a caller wants used
      // arrives through `extraEnv`, so it is always one this file created.
      ...(fixturePath === "" ? {} : { CADRE_RELAY_FIXTURE: fixturePath }),
      ...extraEnv,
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
    origin: `http://${address}`,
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

/**
 * The registry, presence and the writer fence, asserted by a TypeScript client against the running
 * Go binary.
 *
 * This is the block whose absence the header used to explain. `live-parity.test.ts`'s "events the
 * relay pushes" cases are the counterpart: the same event names, the same payload shapes, and the
 * same addressing rule — a registry event reaches exactly the sockets whose workspace membership,
 * explicit share or machine ownership entitles them to the subject.
 *
 * A fresh relay per case, because these tests are about *state*: a machine that came online in one
 * case is still online in the next, and a shared process would make the order they run in part of
 * the assertion.
 */
describe.skipIf(!RUN)("the Go relay serves a machine's registry", () => {
  let relay: GoRelay;
  let sign: (kind: "user" | "machine", id: string) => Promise<string>;
  let clients: RawWsClient[] = [];

  const connect = async (kind: "user" | "machine", id: string): Promise<RawWsClient> => {
    const client = await RawWsClient.open(relay.url);
    clients.push(client);
    const refused = client.closed.then((close) => {
      throw new Error(`the relay refused ${kind}:${id} with close ${close.code}\n${relay.log()}`);
    });
    await Promise.race([client.hello(await sign(kind, id), `h-${id}`), refused]);
    return client;
  };

  /** A `RegistrySession` as a daemon sends it. */
  const session = (sessionId: string, machineId = MACHINE, updatedAt = "2026-08-15T11:00:00.000Z"): RegistrySession => ({
    sessionId, machineId, state: "alive", status: "running", encryptedMeta: "blob", updatedAt,
  });

  /** The next `registry` event of this domain type. */
  const registryEvent = async <T = Record<string, unknown>>(client: RawWsClient, type: string): Promise<T> => {
    for (;;) {
      const event = (await client.next<{ type: string }>("registry")).data;
      if (event.type === type) return event as T;
    }
  };

  let jwksPath: string;
  let fixturePath: string;

  beforeAll(async () => {
    const directory = mkdtempSync(join(tmpdir(), "cadre-go-relay-registry-"));
    jwksPath = join(directory, "jwks.json");
    fixturePath = join(directory, "fixture.json");
    const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
    writeFileSync(jwksPath, JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: KID, alg: "EdDSA", use: "sig" }] }));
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
  }, 240_000);

  beforeEach(async () => {
    relay = await startGoRelay(jwksPath, fixturePath);
  }, 240_000);

  afterEach(async () => {
    for (const client of clients) client.close();
    clients = [];
    await relay?.stop();
  });

  /**
   * The whole of an uplink hello, and — the assertion that matters — the stranger hearing none of
   * it.
   *
   * `registry-rooms.ts` exists because the TypeScript relay used to address every registry event to
   * a room every user socket joined unconditionally, so a user with no workspace, no share and a
   * *denied* `machine.join` received every machine id and every session id in the deployment. A Go
   * relay that broadcast would pass every other case in this file and fail this one.
   */
  it("seeds the registry from a hello and addresses it to whoever may see the machine", async () => {
    const owner = await connect("user", OWNER);
    const stranger = await connect("user", STRANGER);
    // Each user socket is told about its *own* arrival, addressed to `user:<id>`. Consumed here so
    // the assertion at the end is about what the stranger heard of the *machine*.
    await registryEvent(stranger, "registry.user.online");
    const machine = await connect("machine", MACHINE);

    // Online before the hello: a machine is online because its uplink is up, not because it has got
    // around to describing itself.
    const first = await registryEvent<{ machine: MachineInfo }>(owner, "registry.machine.online");
    expect(first.machine.machineId).toBe(MACHINE);
    expect(first.machine.name).toBe("dev-box");
    expect(first.machine.online).toBe(true);
    expect(first.machine.lastSeenAt).toBe("2026-08-15T10:00:00.000Z");
    // Never advertised, so the key is absent rather than `[]`: "this daemon predates mode
    // advertisement" and "this daemon can run nothing" are different messages.
    expect(first.machine).not.toHaveProperty("adapters");

    machine.send({
      type: "uplink",
      data: {
        type: "uplink.hello",
        sessions: [session("s-new")],
        capabilities: ["claude"],
        adapters: [{ vendor: "claude", mode: "pty" }],
        fenceEpoch: 1,
        writerId: "w-a",
      },
    });

    const upsert = await registryEvent<{ session: RegistrySession }>(owner, "registry.session.upsert");
    // Every member survives the relay, including the timestamp as the *string the daemon sent*.
    expect(upsert.session).toEqual(session("s-new"));

    const advertised = await registryEvent<{ machine: MachineInfo }>(owner, "registry.machine.online");
    expect(advertised.machine.capabilities).toEqual(["claude"]);
    expect(advertised.machine.adapters).toEqual([{ vendor: "claude", mode: "pty" }]);

    await settle();
    expect(stranger.received.filter((message) => message.type === "registry")).toEqual([]);
  }, 60_000);

  /** A session the uplink announced is one a client can join, which is what proves the write. */
  it("makes an announced session joinable, and a removed one not", async () => {
    const machine = await connect("machine", MACHINE);
    const owner = await connect("user", OWNER);

    expect(await owner.room({ type: "session.join", sessionId: "s-fresh" }, "r1")).toEqual({ ok: false });

    machine.send({ type: "uplink", data: { type: "uplink.session.upsert", session: session("s-fresh") } });
    await registryEvent(owner, "registry.session.upsert");
    expect(await owner.room({ type: "session.join", sessionId: "s-fresh" }, "r2")).toEqual({ ok: true });

    machine.send({ type: "uplink", data: { type: "uplink.session.removed", sessionId: "s-fresh" } });
    const removed = await registryEvent<{ sessionId: string }>(owner, "registry.session.removed");
    expect(removed.sessionId).toBe("s-fresh");
    expect(await owner.room({ type: "session.join", sessionId: "s-fresh" }, "r3")).toEqual({ ok: false });
  }, 60_000);

  /** A machine's uplink may not write into another machine's registry. */
  it("drops an uplink session that claims another machine", async () => {
    const machine = await connect("machine", MACHINE);
    const viewer = await connect("user", WORKSPACE_VIEWER);
    await registryEvent(viewer, "registry.user.online"); // its own arrival

    machine.send({
      type: "uplink",
      data: { type: "uplink.session.upsert", session: session("s-planted", WORKSPACE_MACHINE) },
    });
    machine.send({ type: "uplink", data: { type: "uplink.session.removed", sessionId: WORKSPACE_SESSION } });
    await settle();
    expect(viewer.received.filter((message) => message.type === "registry")).toEqual([]);
    // The planted row is the assertion that matters, and it is a *join* rather than an event: an
    // upsert is announced to the uplink's own machine rooms, so a relay that wrote the row without
    // checking would emit nothing this viewer could see — and would still have put a session on
    // m-2 that this viewer is then authorized to attach to.
    expect(await viewer.room({ type: "session.join", sessionId: "s-planted" }, "r1")).toEqual({ ok: false });
    // ...and the session it tried to remove is still there.
    expect(await viewer.room({ type: "session.join", sessionId: WORKSPACE_SESSION }, "r2")).toEqual({ ok: true });
  }, 60_000);

  /**
   * ...and it cannot take one over by naming it as its own either.
   *
   * `sessionId` and `machineId` both come from the daemon, so the "this session is mine" check is
   * satisfied by a thief simply declaring itself the owner. The refusal has to be in the write, and
   * what it prevents is an authorization change: with the row reparented, `session.join` authorizes
   * against the thief's machine, so its audience can attach to the victim's session and the
   * victim's cannot. This is a deliberate divergence from the TypeScript store's unconditional
   * upsert, in the fail-closed direction — nothing legitimate moves a session between machines.
   */
  it("refuses an uplink session that takes over another machine's session id", async () => {
    const machine = await connect("machine", MACHINE);
    // The sharee holds an explicit share on m-1 and nothing else, so m-2's session is invisible to
    // them — unless the row is reparented onto m-1, which is exactly what this refuses. (OWNER is
    // no use here: they own both machines in this fixture.)
    const sharee = await connect("user", SHAREE);
    const viewer = await connect("user", WORKSPACE_VIEWER);

    machine.send({
      type: "uplink",
      data: { type: "uplink.session.upsert", session: session(WORKSPACE_SESSION, MACHINE) },
    });
    await settle();

    expect(await sharee.room({ type: "session.join", sessionId: WORKSPACE_SESSION }, "r1")).toEqual({ ok: false });
    // ...and the people who could see it still can.
    expect(await viewer.room({ type: "session.join", sessionId: WORKSPACE_SESSION }, "r2")).toEqual({ ok: true });
  }, 60_000);

  /**
   * F1: a state dir copied onto a second host gives both hosts one identity, and the relay is the
   * only place the two writers can be ordered.
   *
   * Two things are asserted and both are load-bearing: the superseded uplink is told *why* before
   * it is closed, so its daemon can stop retrying rather than reconnect into a loop; and the hello
   * it presented is dropped **whole**, because a writer that lost the lease is describing the
   * sessions the other host is now running.
   */
  it("fences a superseded uplink and refuses to let it repopulate the registry", async () => {
    const owner = await connect("user", OWNER);
    const first = await connect("machine", MACHINE);
    first.send({ type: "uplink", data: { type: "uplink.hello", sessions: [], fenceEpoch: 1, writerId: "w-a" } });
    await registryEvent(owner, "registry.machine.online");

    const second = await connect("machine", MACHINE);
    second.send({ type: "uplink", data: { type: "uplink.hello", sessions: [], fenceEpoch: 2, writerId: "w-b" } });

    const fenced = (await first.next<MachineFencedEvent>("fenced")).data;
    expect(fenced).toEqual({ type: "machine.fenced", machineId: MACHINE, reason: "identity-fenced", fenceEpoch: 2 });
    await first.closed;

    // The loser reconnects with the epoch it still believes in, and brings its sessions.
    const loser = await connect("machine", MACHINE);
    loser.send({
      type: "uplink",
      data: { type: "uplink.hello", sessions: [session("s-from-the-loser")], fenceEpoch: 1, writerId: "w-a" },
    });
    await loser.next("fenced");
    await loser.closed;

    expect(await owner.room({ type: "session.join", sessionId: "s-from-the-loser" }, "r1")).toEqual({ ok: false });
  }, 60_000);

  /** A daemon with no lease at all — an older one, or one with no counter file — is still served. */
  it("serves an uplink that presents no lease", async () => {
    const owner = await connect("user", OWNER);
    const machine = await connect("machine", MACHINE);
    machine.send({ type: "uplink", data: { type: "uplink.hello", sessions: [session("s-no-lease")] } });

    const upsert = await registryEvent<{ session: RegistrySession }>(owner, "registry.session.upsert");
    expect(upsert.session.sessionId).toBe("s-no-lease");
    await settle();
    expect(machine.received.filter((message) => message.type === "fenced")).toEqual([]);
  }, 60_000);

  /**
   * Presence, in the merge the 0c spec defines: the relay counts its own attachments as `verified`
   * and merges the daemon's local snapshot in as `verified: false`.
   */
  it("merges the daemon's viewers with the relay's own, and retires a departing one", async () => {
    const machine = await connect("machine", MACHINE);
    machine.send({
      type: "uplink",
      data: { type: "uplink.presence", sessionId: SESSION, viewers: [{ userId: "u-local", name: "At the keyboard" }] },
    });
    const local = (await machine.next<PresenceEvent>("presence")).data;
    expect(local.viewers).toEqual([{ userId: "u-local", name: "At the keyboard", verified: false }]);

    const owner = await connect("user", OWNER);
    expect(await owner.room({ type: "session.join", sessionId: SESSION }, "r1")).toEqual({ ok: true });

    const merged = (await owner.next<PresenceEvent>("presence")).data;
    expect(merged.sessionId).toBe(SESSION);
    expect(merged.viewers).toEqual([
      { userId: "u-local", name: "At the keyboard", verified: false },
      // The display name from the identity store, not the id — a presence list is read by a person.
      { userId: OWNER, name: "The Owner", verified: true },
    ]);
    // The machine hears the same list: `presence` is addressed to the session room *and* the uplink.
    expect((await machine.next<PresenceEvent>("presence")).data.viewers).toHaveLength(2);

    // Leaving retires the relay viewer and tells the machine, which is the only party that can
    // close its own `relay:<machineId>:<userId>` attachment.
    expect(await owner.room({ type: "session.leave", sessionId: SESSION }, "r2")).toEqual({ ok: true });
    const left = (await machine.next<RelayViewerLeft>("viewer.left")).data;
    expect(left).toEqual({ type: "relay.viewer.left", machineId: MACHINE, sessionId: SESSION, userId: OWNER });
  }, 60_000);

  /**
   * A user's own online/offline transition reaches themselves and the workspaces they belong to —
   * and not the sharees of their machines.
   */
  it("announces a user online to their own workspaces and nobody else's", async () => {
    const watcher = await connect("user", WORKSPACE_VIEWER);
    expect(await registryEvent<{ userId: string }>(watcher, "registry.user.online")).toEqual({
      type: "registry.user.online", userId: WORKSPACE_VIEWER,
    });

    // OWNER is in no workspace, so the workspace viewer must not hear about them at all.
    const owner = await connect("user", OWNER);
    await settle();
    expect(watcher.received.filter((message) => message.type === "registry")).toEqual([]);
    owner.close();
    await settle();
    expect(watcher.received.filter((message) => message.type === "registry")).toEqual([]);
  }, 60_000);

  /** The machine's departure is announced to the same audience its arrival was. */
  it("announces a machine offline when its last uplink goes", async () => {
    const owner = await connect("user", OWNER);
    const machine = await connect("machine", MACHINE);
    await registryEvent(owner, "registry.machine.online");

    const second = await connect("machine", MACHINE);
    machine.close();
    await settle();
    // Still one uplink left: reporting offline here would blink the machine on every reconnect.
    expect(owner.received.filter((message) => message.type === "registry")).toEqual([]);

    second.close();
    expect(await registryEvent<{ machineId: string }>(owner, "registry.machine.offline")).toEqual({
      type: "registry.machine.offline", machineId: MACHINE,
    });
  }, 60_000);

  /**
   * `uplink.key.grant` is stored and delivered — to the grantee's own room, and to nobody else's.
   *
   * The negative half is the assertion that matters. SHAREE holds an explicit share on this
   * machine, so they receive every `registry.*` event about it; a grant is not one of those. It
   * carries key material boxed for one person, and addressing it at the machine's audience would
   * hand it to everyone entitled to *see* the machine.
   *
   * `keyId` round-trips unchanged because it is part of the row's identity: a rotation adds a grant
   * beside the old one, and a grantee who loses the older epochs loses every archive chunk written
   * before the rotation. The Go suite asserts the accumulation against Postgres; what this asserts
   * is that the epoch survives the wire.
   */
  it("stores a key grant and delivers it to the grantee alone", async () => {
    const owner = await connect("user", OWNER);
    const sharee = await connect("user", SHAREE);
    const machine = await connect("machine", MACHINE);
    await registryEvent(owner, "registry.machine.online");

    const grant = {
      machineId: MACHINE, scope: "machine" as const, granteeUserId: OWNER,
      boxedKey: "k", nonce: "n", senderPublicKey: "p", keyId: 4,
    };
    machine.send({ type: "uplink", data: { type: "uplink.key.grant", grant } });

    expect((await owner.next<{ type: string; grant: typeof grant }>("key.grant")).data)
      .toEqual({ type: "key.grant", grant });
    await settle();
    expect(sharee.received.filter((message) => message.type === "key.grant")).toEqual([]);

    machine.send({ type: "uplink", data: { type: "uplink.session.upsert", session: session("s-after-grant") } });
    expect((await registryEvent<{ session: RegistrySession }>(owner, "registry.session.upsert")).session.sessionId)
      .toBe("s-after-grant");
  }, 60_000);

  /**
   * A grant naming a machine that is not the uplink's own is dropped: nothing stored, nobody told.
   *
   * The same ownership question the reparenting refusal answers for `uplink.session.upsert`, and it
   * has to be answered again here because the payload names its own subject. Without it any
   * enrolled machine could hand a `key.grant` naming *another* machine to anyone it chose, and the
   * row would sit in that machine's grant list for the REST route to serve.
   */
  it("drops a key grant that names another machine", async () => {
    const owner = await connect("user", OWNER);
    const machine = await connect("machine", WORKSPACE_MACHINE);

    machine.send({
      type: "uplink",
      data: {
        type: "uplink.key.grant",
        grant: {
          machineId: MACHINE, scope: "machine", granteeUserId: OWNER,
          boxedKey: "planted", nonce: "n", senderPublicKey: "p",
        },
      },
    });
    await settle();
    expect(owner.received.filter((message) => message.type === "key.grant")).toEqual([]);
  }, 60_000);

  /**
   * `/health`, with the posture `health.ts` argues for: 200 whatever the dependencies are doing,
   * and a body that is an allowlist of fixed tokens.
   *
   * The relay this block starts has a fixture store and no database, so `postgres` is `disabled` —
   * a fact about the deployment rather than a failure — and `outbox` is omitted entirely because no
   * revocation watcher is running. `visibility` *is* present: re-derivation runs on every
   * deployment, fixture or not, because the gap it closes is not a property of the store.
   */
  it("answers /health with an allowlist and nothing else", async () => {
    const response = await fetch(`${relay.origin}/health`);
    expect(response.status).toBe(200);
    expect(await response.json())
      .toEqual({ status: "ok", checks: { postgres: "disabled", redis: "disabled", visibility: "ok" } });

    // And still exactly two routes.
    expect((await fetch(`${relay.origin}/`)).status).toBe(404);
    expect((await fetch(`${relay.origin}/machines`)).status).toBe(404);
  }, 60_000);
});

/**
 * §4.3's revocation, asserted by a TypeScript client against the running Go binary.
 *
 * ## Why this block needs a database when the rest of the file does not
 *
 * The lattice can be a JSON fixture because a room verdict is a pure function of it. A floor
 * cannot: the Go relay reads it from `cadre-api`'s `authorization_epoch`, and the event that
 * triggers the disconnect comes out of the `lifecycle_event` outbox in the same schema. Faking
 * either would test a fake.
 *
 * So this block builds one — under the same rule `packages/api/internal/dbtest` follows and for
 * the same reason, which is that on a development machine `DATABASE_URL` points at the live
 * `cadre` database: that variable is used **only** to reach the server and issue `CREATE
 * DATABASE`, the relay is pointed at the freshly created `cadre_api_test_*` database instead,
 * and it is dropped afterwards. With `DATABASE_URL` unset the block skips, exactly as the Go
 * side does.
 *
 * The relay is started with the *fixture* lattice and `CADRE_RELAY_EPOCH_URL` at the throwaway.
 * That combination exists for this: it keeps Prisma's migration history out of the loop while
 * still exercising the real floor, the real outbox read and the real sweep.
 *
 * ## The schema comes from the migrations, not from a transcription
 *
 * `createEpochDatabase` runs `packages/api/migrations/*.sql`. A hand-copied DDL would drift the
 * day a migration changes, and the drift would look like the relay being broken.
 */
const EPOCH_DSN = process.env["DATABASE_URL"];
const REVOCATION = RUN && EPOCH_DSN !== undefined && EPOCH_DSN.trim() !== "";

/** The schema `cadre-api` owns, which the relay reads and this block migrates. */
const API_SCHEMA = "api";
/** Prefixed like `dbtest.DatabasePrefix`, so a leaked database is identifiable as a test's. */
const THROWAWAY = "cadre_api_test_go_conformance";
/** The visibility block's own throwaway, so the two blocks cannot fight over one database. */
const VISIBILITY_THROWAWAY = "cadre_api_test_go_visibility";

/**
 * The statements of a goose migration's `Up` section.
 *
 * Every statement in `packages/api/migrations` is wrapped in a `StatementBegin`/`StatementEnd`
 * pair, so each block is exactly one statement and no SQL splitting is needed. That is an
 * assumption about someone else's files, so it is **checked**: anything left over outside the
 * blocks throws rather than being skipped, because a silently skipped `CREATE TABLE` would
 * surface as the relay failing to read a floor that was never created.
 */
const gooseUpStatements = (sql: string, file: string): string[] => {
  const start = sql.indexOf("-- +goose Up");
  if (start === -1) throw new Error(`${file} has no "-- +goose Up" section`);
  const down = sql.indexOf("-- +goose Down", start);
  const body = down === -1 ? sql.slice(start) : sql.slice(start, down);

  const statements: string[] = [];
  const remainder = body.replace(
    /-- \+goose StatementBegin([\s\S]*?)-- \+goose StatementEnd/g,
    (_match, statement: string) => {
      statements.push(statement.trim());
      return "";
    },
  );
  const leftover = remainder
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.trim().startsWith("--"))
    .join("\n");
  if (leftover !== "") {
    throw new Error(`${file} has SQL outside a StatementBegin/StatementEnd block, which this loader would skip:\n${leftover}`);
  }
  return statements;
};

type EpochDatabase = {
  /** The plain DSN, which is what the Go relay is handed. */
  dsn: string;
  /**
   * The same database with Prisma's `?schema=` parameter, which is how *this file* selects the
   * schema and which the Go relay must never be given: `schema` is a Prisma-ism, and pgx passes
   * an unknown query parameter to Postgres as a configuration setting, so the relay would fail to
   * start with `unrecognized configuration parameter "schema"`. The relay names its schema with
   * `CADRE_API_DB_SCHEMA` instead.
   */
  prismaDsn: string;
  drop: () => Promise<void>;
};

/**
 * Create a throwaway database, migrate `cadre-api`'s schema into it, and return its DSN.
 *
 * `name` is one of the two constants above and is never derived from the environment: it is
 * interpolated into `DROP DATABASE`, and the whole safety rule of this file is that nothing but a
 * `cadre_api_test_*` database it created itself is ever dropped.
 */
const createEpochDatabase = async (name = THROWAWAY): Promise<EpochDatabase> => {
  const { PrismaClient } = await import("@prisma/client");
  const admin = new PrismaClient({ datasourceUrl: EPOCH_DSN });
  try {
    // A leftover from a crashed run would fail the create. Safe because the name is a constant
    // carrying the test prefix, never anything derived from the environment.
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.$disconnect();
  }

  const target = new URL(EPOCH_DSN as string);
  target.pathname = `/${name}`;
  const bare = new PrismaClient({ datasourceUrl: target.toString() });
  try {
    // The schema first: everything below is unqualified, and the relay's own pool only ever
    // points `search_path` at it.
    await bare.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${API_SCHEMA}"`);
  } finally {
    await bare.$disconnect();
  }

  const migrated = new URL(target.toString());
  migrated.searchParams.set("schema", API_SCHEMA);
  const db = new PrismaClient({ datasourceUrl: migrated.toString() });
  try {
    const directory = resolve(__dirname, "../../api/migrations");
    const files = readdirSync(directory)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    for (const file of files) {
      for (const statement of gooseUpStatements(readFileSync(join(directory, file), "utf8"), file)) {
        await db.$executeRawUnsafe(statement);
      }
    }
  } finally {
    await db.$disconnect();
  }

  return {
    dsn: target.toString(),
    prismaDsn: migrated.toString(),
    drop: async () => {
      const cleanup = new PrismaClient({ datasourceUrl: EPOCH_DSN });
      try {
        await cleanup.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await cleanup.$disconnect();
      }
    },
  };
};

describe.skipIf(!REVOCATION)("the Go relay enforces the authorization epoch floor", () => {
  let relay: GoRelay;
  let epoch: EpochDatabase;
  let bump: (userId: string) => Promise<number>;
  let sign: (userId: string, aze?: number) => Promise<string>;
  let closeWriter: () => Promise<void>;
  const clients: RawWsClient[] = [];

  const open = async (): Promise<RawWsClient> => {
    const client = await RawWsClient.open(relay.url);
    clients.push(client);
    return client;
  };

  beforeAll(async () => {
    epoch = await createEpochDatabase();

    const directory = mkdtempSync(join(tmpdir(), "cadre-go-relay-revocation-"));
    const jwksPath = join(directory, "jwks.json");
    const fixturePath = join(directory, "fixture.json");
    const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
    writeFileSync(jwksPath, JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: KID, alg: "EdDSA", use: "sig" }] }));
    writeFileSync(fixturePath, JSON.stringify(FIXTURE));

    sign = async (userId, aze) => {
      const claims: Record<string, unknown> = { kind: "user" };
      // Absent rather than 0 when unspecified: `cadre-api` omits `aze` for a principal that has
      // never been bumped, and "no claim at all, once a floor exists" is its own rule (§4.3).
      if (aze !== undefined) claims["aze"] = aze;
      return await new SignJWT(claims)
        .setProtectedHeader({ alg: "EdDSA", kid: KID })
        .setSubject(userId)
        .setIssuer(ISSUER)
        .setAudience(USER_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
    };

    const { PrismaClient } = await import("@prisma/client");
    const writer = new PrismaClient({ datasourceUrl: epoch.prismaDsn });
    closeWriter = async () => await writer.$disconnect();
    // What `lifecycle.Store.BumpEpoch` does, in the language of the service that calls it: the
    // counter and the outbox event in **one transaction**, which is the property that makes the
    // outbox transactional and the reason a consumer can trust what it reads. `commit_id` is left
    // to its DEFAULT of `pg_current_xact_id()`, which is what the reader orders by.
    bump = async (userId) =>
      await writer.$transaction(async (tx) => {
        const raised = await tx.$queryRawUnsafe<Array<{ epoch: bigint }>>(
          `INSERT INTO "${API_SCHEMA}".authorization_epoch (principal_kind, principal_id, epoch)
                VALUES ('user', $1, 1)
           ON CONFLICT (principal_kind, principal_id)
           DO UPDATE SET epoch = authorization_epoch.epoch + 1, updated_at = now()
             RETURNING epoch`,
          userId,
        );
        const reached = Number(raised[0]?.epoch);
        await tx.$executeRawUnsafe(
          `INSERT INTO "${API_SCHEMA}".lifecycle_event (event_type, subject_kind, subject_id, reason, epoch)
                VALUES ('authorization.epoch.bumped', 'user', $1, 'share.revoked', $2::bigint)`,
          userId,
          reached,
        );
        return reached;
      });

    relay = await startGoRelay(jwksPath, fixturePath, { CADRE_RELAY_EPOCH_URL: epoch.dsn });
  }, 240_000);

  afterAll(async () => {
    for (const client of clients) client.close();
    clients.length = 0;
    await relay?.stop();
    await closeWriter?.();
    await epoch?.drop();
  });

  /**
   * The whole of §4.3 on the wire, link by link.
   *
   * The last assertion is what makes this a revocation rather than a mass disconnect: the
   * reconnected client is in the same room as the one being dropped, so a sweep addressed at the
   * room would take out the session it had just authorized.
   */
  it("drops the socket a bump invalidated, refuses its token, and leaves the reconnect alone", async () => {
    const user = "u-revoked";
    const before = await sign(user);

    const live = await open();
    expect(await live.hello(before, "h-live")).toEqual({ kind: "user", id: user });

    expect(await bump(user)).toBe(1);

    // The terminal event is written before the close, so a client that reads until the close sees
    // why it was dropped (§4.3).
    const revoked = await live.next<Record<string, unknown>>("revoked");
    expect(revoked.data).toEqual({
      type: "authorization.revoked",
      principalKind: "user",
      principalId: user,
      epoch: 1,
      reason: "share.revoked",
    });
    // Normal closure, not a 4xxx code: the reason is in the event, and §3's application codes are
    // handshake verdicts. See `CloseRevoked` in the Go relay for the full argument.
    expect((await live.closed).code).toBe(1000);

    // The same token no longer opens a new connection. The floor refuses it at the handshake,
    // with the protocol's single refusal verdict and nothing that says which rule refused it.
    const stale = await open();
    stale.send({ type: "hello", id: "h-stale", data: { token: before } });
    expect((await stale.closed).code).toBe(4401);

    // A token minted after the bump is admitted, and stays admitted.
    const current = await open();
    expect(await current.hello(await sign(user, 1), "h-current")).toEqual({ kind: "user", id: user });
    await settle(1500);
    expect(current.received.filter((message) => message.type === "revoked")).toEqual([]);
  }, 60_000);

  /**
   * The subtle half of §4.3: once a principal has a floor, a token carrying **no** `aze` must
   * fail. Otherwise omitting the claim is the way around revocation.
   */
  it("refuses a token with no epoch claim once the principal has a floor", async () => {
    const user = "u-no-aze";
    await bump(user);

    const client = await open();
    client.send({ type: "hello", id: "h", data: { token: await sign(user) } });
    expect((await client.closed).code).toBe(4401);
  }, 60_000);

  /**
   * The floor is inclusive, and it reaches only the principal it names. Both are rules the Go
   * verifier's contract corpus pins; asserting them here proves the wiring reaches the running
   * binary rather than only the unit test.
   */
  it("admits a token at the floor, and one from a principal that has never been bumped", async () => {
    const user = "u-at-floor";
    const reached = await bump(user);

    const atFloor = await open();
    expect(await atFloor.hello(await sign(user, reached), "h-at")).toEqual({ kind: "user", id: user });

    const untouched = await open();
    expect(await untouched.hello(await sign(OWNER), "h-none")).toEqual({ kind: "user", id: OWNER });
  }, 60_000);
});

/**
 * Visibility rooms are re-derived while a socket is open, asserted by a TypeScript client that
 * loses access **without reconnecting**.
 *
 * ## Why this block needs Postgres when almost none of the others do
 *
 * The defect is not "the relay computes the wrong rooms" — it computed them correctly, once, at the
 * handshake — it is "the relay never asks again". Proving that it now asks means changing the
 * answer underneath a live connection, and the JSON fixture the rest of this file uses is read from
 * disk at startup and never re-read. Making it re-readable would put the mechanism under test
 * inside the test's own prop.
 *
 * So this block starts the relay against a real lattice: a throwaway `cadre_api_test_*` database
 * with `packages/relay/prisma/schema.prisma` pushed into `public` and `cadre-api`'s migrations run
 * into `api`, and the `WorkspaceMember` row is deleted with SQL exactly as a REST route would. Both
 * halves of the schema come from the files that define them — `prisma db push` rather than a
 * transcription of the models, and the goose migrations rather than a copy of their DDL — because a
 * hand-copied schema drifts the day someone changes the real one, and the drift looks like the
 * relay being broken.
 *
 * `prisma db push` runs against a `cadre_api_test_*` database and nothing else, which is what
 * `scripts/guarded-prisma.mjs` exists to enforce for a human running the same command; here the
 * name is a constant in this file and the DSN is one this file created.
 */
const VISIBILITY = REVOCATION;

/** How often the relay under test re-derives. Short enough to assert against, long enough to be a poll. */
const VISIBILITY_INTERVAL_MS = 200;

/**
 * Push `packages/relay/prisma/schema.prisma` into a database.
 *
 * The Prisma CLI is invoked through `node <cli>` rather than through `node_modules/.bin/prisma`,
 * which on Windows is a `.CMD` shim `execFile` cannot run without a shell. `DATABASE_URL` is passed
 * in the child's environment and wins over the `.env` the CLI also loads — dotenv does not override
 * an existing variable — and the datasource it reports is checked rather than assumed, because
 * "which database did that just touch" is not a question to leave to a library's precedence rules.
 */
const pushPrismaSchema = async (dsn: string, databaseName: string): Promise<void> => {
  const cli = require.resolve("prisma/build/index.js");
  const schema = resolve(__dirname, "../prisma/schema.prisma");
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [cli, "db", "push", "--schema", schema, "--skip-generate", "--accept-data-loss"],
    { env: { ...process.env, DATABASE_URL: dsn }, cwd: resolve(__dirname, "..") },
  );
  if (!stdout.includes(databaseName)) {
    throw new Error(`prisma db push did not report the throwaway database ${databaseName}:\n${stdout}`);
  }
};

describe.skipIf(!VISIBILITY)("the Go relay re-derives visibility while a socket is open", () => {
  let relay: GoRelay;
  let database: EpochDatabase;
  let sign: (kind: "user" | "machine", id: string) => Promise<string>;
  let sql: (statement: string) => Promise<unknown>;
  let closeWriter: () => Promise<void>;
  const clients: RawWsClient[] = [];

  /** Two members of one workspace, and the machine in it that neither of them owns. */
  const KEPT = "u-kept";
  const REMOVED = "u-removed";
  const MACHINE_OWNER = "u-machine-owner";
  const WORKSPACE = "ws-visible";
  const WS_MACHINE = "m-visible";

  const connect = async (kind: "user" | "machine", id: string): Promise<RawWsClient> => {
    const client = await RawWsClient.open(relay.url);
    clients.push(client);
    const refused = client.closed.then((close) => {
      throw new Error(`the relay refused ${kind}:${id} with close ${close.code}`);
    });
    await Promise.race([client.hello(await sign(kind, id), `h-${id}`), refused]);
    return client;
  };

  const registrySessions = (client: RawWsClient): string[] =>
    client.received
      .filter((message) => message.type === "registry")
      .map((message) => message.data as { type: string; session?: RegistrySession })
      .filter((event) => event.type === "registry.session.upsert")
      .map((event) => event.session?.sessionId ?? "");

  const upsert = (client: RawWsClient, sessionId: string): void => {
    client.send({
      type: "uplink",
      data: {
        type: "uplink.session.upsert",
        session: {
          sessionId, machineId: WS_MACHINE, state: "alive", status: "running",
          encryptedMeta: "", updatedAt: new Date().toISOString(),
        },
      },
    });
  };

  beforeAll(async () => {
    database = await createEpochDatabase(VISIBILITY_THROWAWAY);
    await pushPrismaSchema(database.dsn, VISIBILITY_THROWAWAY);

    const { PrismaClient } = await import("@prisma/client");
    const writer = new PrismaClient({ datasourceUrl: database.prismaDsn });
    closeWriter = async () => await writer.$disconnect();
    sql = async (statement) => await writer.$executeRawUnsafe(statement);

    // The lattice, seeded as the REST routes would have left it: two members of one workspace, and
    // a machine in that workspace owned by a third user — so the *only* thing putting either member
    // in earshot of that machine is `ws:<id>`. Owned by one of them and the owner room would
    // deliver anyway, and the case would pass with the sweep deleted.
    for (const id of [KEPT, REMOVED, MACHINE_OWNER]) {
      await sql(`INSERT INTO public."User" ("id", "displayName") VALUES ('${id}', '${id}')`);
    }
    await sql(`INSERT INTO public."Workspace" ("id", "name") VALUES ('${WORKSPACE}', 'Visible')`);
    for (const id of [KEPT, REMOVED]) {
      await sql(`INSERT INTO public."WorkspaceMember" ("workspaceId", "userId", "role")
                 VALUES ('${WORKSPACE}', '${id}', 'member')`);
    }
    await sql(`INSERT INTO public."Machine" ("id", "publicKey", "name", "ownerUserId", "workspaceId")
               VALUES ('${WS_MACHINE}', 'pk-${WS_MACHINE}', 'shared-box', '${MACHINE_OWNER}', '${WORKSPACE}')`);

    const directory = mkdtempSync(join(tmpdir(), "cadre-go-relay-visibility-"));
    const jwksPath = join(directory, "jwks.json");
    const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
    writeFileSync(jwksPath, JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: KID, alg: "EdDSA", use: "sig" }] }));
    sign = (kind, id) =>
      new SignJWT({ kind })
        .setProtectedHeader({ alg: "EdDSA", kid: KID })
        .setSubject(id)
        .setIssuer(ISSUER)
        .setAudience(kind === "machine" ? MACHINE_AUDIENCE : USER_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);

    // No fixture: the empty path is what starts this relay against `DATABASE_URL` instead.
    relay = await startGoRelay(jwksPath, "", {
      DATABASE_URL: database.dsn,
      CADRE_API_DB_SCHEMA: API_SCHEMA,
      CADRE_RELAY_VISIBILITY_INTERVAL: `${VISIBILITY_INTERVAL_MS}ms`,
    });
  }, 240_000);

  afterAll(async () => {
    for (const client of clients) client.close();
    clients.length = 0;
    await relay?.stop();
    await closeWriter?.();
    await database?.drop();
  });

  /**
   * The headline case.
   *
   * A removed workspace member stops receiving that workspace's registry events, on the connection
   * they already hold, while a member who stayed keeps receiving them. The second half is what
   * makes this a *removal* rather than a mass disconnect or an emitter that broke: one socket goes
   * quiet and the other does not, from the same event.
   */
  it("stops delivering a workspace's registry events to a member removed mid-connection", async () => {
    const kept = await connect("user", KEPT);
    const removed = await connect("user", REMOVED);
    const machine = await connect("machine", WS_MACHINE);

    // Both are in the room to begin with, which is the baseline the removal is measured against.
    upsert(machine, "s-before");
    await settle(VISIBILITY_INTERVAL_MS * 4);
    expect(registrySessions(kept)).toContain("s-before");
    expect(registrySessions(removed)).toContain("s-before");

    // The `WorkspaceMember` row goes, exactly as a member-removal route would leave the database.
    // Nothing tells the relay; it has to ask.
    await sql(`DELETE FROM public."WorkspaceMember"
               WHERE "workspaceId" = '${WORKSPACE}' AND "userId" = '${REMOVED}'`);
    await settle(VISIBILITY_INTERVAL_MS * 6);

    // Neither socket has reconnected. Both are the same connections as above.
    kept.received.length = 0;
    removed.received.length = 0;
    upsert(machine, "s-after");
    await settle(VISIBILITY_INTERVAL_MS * 4);

    expect(registrySessions(kept)).toContain("s-after");
    expect(registrySessions(removed)).toEqual([]);
  }, 240_000);

  /**
   * The other direction, on the same socket: a membership *granted* mid-connection starts
   * delivering.
   *
   * Asserted because a sweep that only ever leaves would pass the case above and be a different
   * bug — one that slowly empties every room it touches.
   */
  it("starts delivering to a member added mid-connection", async () => {
    const late = "u-late";
    await sql(`INSERT INTO public."User" ("id", "displayName") VALUES ('${late}', '${late}')`);
    const client = await connect("user", late);
    const machine = await connect("machine", WS_MACHINE);

    upsert(machine, "s-not-yet");
    await settle(VISIBILITY_INTERVAL_MS * 4);
    expect(registrySessions(client)).toEqual([]);

    await sql(`INSERT INTO public."WorkspaceMember" ("workspaceId", "userId", "role")
               VALUES ('${WORKSPACE}', '${late}', 'viewer')`);
    await settle(VISIBILITY_INTERVAL_MS * 6);

    upsert(machine, "s-now");
    await settle(VISIBILITY_INTERVAL_MS * 4);
    expect(registrySessions(client)).toEqual(["s-now"]);
  }, 240_000);

  /**
   * A session room survives a visibility sweep.
   *
   * `session:<id>` is joined by an explicit `room` request that ran its own `effectiveRole` check,
   * and a resync that tore it down would disconnect a live attachment on grounds it never examined.
   * The sweep owns `ws:` and `share:` and nothing else.
   */
  it("does not disturb an explicit session attachment", async () => {
    const kept = await connect("user", KEPT);
    const machine = await connect("machine", WS_MACHINE);
    upsert(machine, "s-attached");
    await settle(VISIBILITY_INTERVAL_MS * 3);

    expect(await kept.room({ type: "session.join", sessionId: "s-attached" }, "r-attach")).toEqual({ ok: true });
    await settle(VISIBILITY_INTERVAL_MS * 5);

    // Still in the session room several sweeps later: a frame from the machine reaches this client.
    machine.send({
      type: "frame",
      data: {
        type: "relay.frame", scope: "session", machineId: WS_MACHINE, sessionId: "s-attached",
        nonce: "n", ciphertext: "still-attached",
      },
    });
    expect((await kept.next<RelayFrame>("frame")).data.ciphertext).toBe("still-attached");
  }, 240_000);

  /** The watcher reports itself at `/health`, so a deployment that stopped enforcing can be paged on. */
  it("reports the visibility sweep at /health", async () => {
    const body = await (await fetch(`${relay.origin}/health`)).json();
    expect(body).toMatchObject({ status: "ok", checks: { visibility: "ok" } });
  }, 60_000);
});

/**
 * Two Go relay **processes**, one Redis, and TypeScript clients on both of them.
 *
 * This is the multi-node claim at its strongest available strength. The Go suite proves the same
 * behaviours, but it proves them with two `Server` values inside one test binary — one scheduler,
 * one heap, and one author's idea of what a client does. Here they are two operating-system
 * processes that share nothing but a Redis and a JWKS file, driven by the `ws` client the
 * TypeScript relay's own parity suite uses.
 *
 * Skipped unless `CADRE_RELAY_REDIS_URL` names a Redis, on top of the `GO_RELAY_CONFORMANCE=1` gate
 * every block here carries:
 *
 * ```sh
 * GO_RELAY_CONFORMANCE=1 CADRE_RELAY_REDIS_URL=redis://127.0.0.1:16379/1 \
 *   pnpm --filter cadre-relay exec vitest run src/go-relay-conformance.test.ts
 * ```
 *
 * The two relays are given a key prefix minted per run, so nothing here can read or write a key
 * belonging to a real deployment, to the TypeScript relay's own unprefixed `presence:*` keys, or to
 * a previous run of this file.
 */
const MULTI_NODE_REDIS = (process.env["CADRE_RELAY_REDIS_URL"] ?? "").trim();
const MULTI_NODE = RUN && MULTI_NODE_REDIS !== "";

/** A session-scoped frame for the multi-node block. */
const crossNodeFrame = (ciphertext: string): RelayFrame => ({
  type: "relay.frame", scope: "session", machineId: MACHINE, sessionId: SESSION, nonce: "n", ciphertext,
});

describe.skipIf(!MULTI_NODE)("two Go relay processes behind one Redis serve one deployment", () => {
  let nodeA: GoRelay;
  let nodeB: GoRelay;
  let sign: (kind: "user" | "machine", id: string) => Promise<string>;
  const clients: RawWsClient[] = [];

  /** Connect to a named node and complete the handshake. */
  const connect = async (relay: GoRelay, kind: "user" | "machine", id: string): Promise<RawWsClient> => {
    const client = await RawWsClient.open(relay.url);
    clients.push(client);
    const refused = client.closed.then((close) => {
      throw new Error(`the relay refused ${kind}:${id} with close ${close.code}`);
    });
    await Promise.race([client.hello(await sign(kind, id), `h-${id}-${clients.length}`), refused]);
    return client;
  };

  const registryEvents = (client: RawWsClient): { type: string; machine?: MachineInfo }[] =>
    client.received
      .filter((message) => message.type === "registry")
      .map((message) => message.data as { type: string; machine?: MachineInfo });

  beforeAll(async () => {
    const directory = mkdtempSync(join(tmpdir(), "cadre-go-relay-multinode-"));
    const jwksPath = join(directory, "jwks.json");
    const fixturePath = join(directory, "fixture.json");

    const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
    writeFileSync(jwksPath, JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: KID, alg: "EdDSA", use: "sig" }] }));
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

    const prefix = `cadre_relay_conformance_${Math.random().toString(36).slice(2, 10)}:`;
    const shared = { CADRE_RELAY_REDIS_URL: MULTI_NODE_REDIS, CADRE_RELAY_REDIS_PREFIX: prefix };
    // Node ids are named rather than left to the default, so a failure's log lines say which
    // process did what.
    nodeA = await startGoRelay(jwksPath, fixturePath, { ...shared, CADRE_RELAY_NODE_ID: "conformance-a" });
    nodeB = await startGoRelay(jwksPath, fixturePath, { ...shared, CADRE_RELAY_NODE_ID: "conformance-b" });
    // The subscribers confirm their SUBSCRIBE during startup, but the two processes were started
    // sequentially; one settle is enough for both to be listening before the first case publishes.
    await settle(500);
  }, 240_000);

  // Every case closes its own connections, and that is load-bearing rather than tidiness: machine
  // liveness is now *shared*, so an uplink left open by an earlier case means the next case's
  // `hello` is not the machine's first anywhere and correctly announces nothing. Leaving them open
  // would make each case depend on the order the file happens to run in.
  afterEach(async () => {
    for (const client of clients) client.close();
    clients.length = 0;
    // Long enough for both processes to run their teardown and withdraw from the shared sets.
    await settle(600);
  });

  afterAll(async () => {
    await nodeA?.stop();
    await nodeB?.stop();
  });

  /** A frame from a machine's uplink on one process reaches the person watching on the other. */
  it("carries a frame between an uplink on one process and a client on the other", async () => {
    const machine = await connect(nodeA, "machine", MACHINE);
    const owner = await connect(nodeB, "user", OWNER);
    expect(await owner.room({ type: "session.join", sessionId: SESSION }, "mn-join")).toEqual({ ok: true });

    machine.send({ type: "frame", data: crossNodeFrame("crossed") });
    expect((await owner.next<RelayFrame>("frame")).data.ciphertext).toBe("crossed");

    // And back, which travels by `uplink:<id>` rather than `session:<id>` and is stamped with the
    // relay-verified sender on the way.
    owner.send({ type: "frame", data: { ...crossNodeFrame("returned"), senderUserId: "u-lies" } });
    const delivered = (await machine.next<RelayFrame>("frame")).data;
    expect(delivered.ciphertext).toBe("returned");
    expect(delivered.senderUserId).toBe(OWNER);
  }, 120_000);

  /**
   * The lattice is not widened by crossing a process boundary.
   *
   * The sharee holds an explicit `Share` on the machine and is entitled; the stranger is in nothing.
   * Both are connected to the *other* process from the uplink, so both learn about the machine only
   * through the fan-out — and only one of them may.
   */
  it("delivers a crossed registry event to the entitled client and to nobody else", async () => {
    const sharee = await connect(nodeB, "user", SHAREE);
    const stranger = await connect(nodeB, "user", STRANGER);
    await settle(300);
    sharee.received.length = 0;
    stranger.received.length = 0;

    await connect(nodeA, "machine", MACHINE);
    await settle(1000);

    const online = registryEvents(sharee).filter((event) => event.type === "registry.machine.online");
    expect(online.map((event) => event.machine?.machineId)).toContain(MACHINE);
    expect(registryEvents(stranger)).toEqual([]);
  }, 120_000);

  /** A machine whose uplink is on one process is announced offline to the other when it drops. */
  it("announces a machine offline across processes when its uplink goes", async () => {
    const owner = await connect(nodeB, "user", OWNER);
    const machine = await connect(nodeA, "machine", MACHINE);
    await settle(500);
    owner.received.length = 0;

    machine.close();
    await settle(2000);

    const offline = registryEvents(owner).filter((event) => event.type === "registry.machine.offline");
    expect(offline.length).toBeGreaterThan(0);
  }, 120_000);

  /** Presence merges the viewers each process holds, which is what the daemon reads. */
  it("reports viewers from both processes to the machine's uplink", async () => {
    const machine = await connect(nodeA, "machine", MACHINE);
    const ownerOnA = await connect(nodeA, "user", OWNER);
    expect(await ownerOnA.room({ type: "session.join", sessionId: SESSION }, "mn-p1")).toEqual({ ok: true });
    const shareeOnB = await connect(nodeB, "user", SHAREE);
    expect(await shareeOnB.room({ type: "session.join", sessionId: SESSION }, "mn-p2")).toEqual({ ok: true });
    await settle(1500);

    const presence = machine.received
      .filter((message) => message.type === "presence")
      .map((message) => message.data as PresenceEvent)
      .filter((event) => event.sessionId === SESSION);
    expect(presence.length).toBeGreaterThan(0);
    const latest = presence[presence.length - 1]!;
    expect(latest.viewers.map((viewer) => viewer.userId).sort()).toEqual([OWNER, SHAREE].sort());
    expect(latest.viewers.every((viewer) => viewer.verified === true)).toBe(true);
  }, 120_000);

  /** Both processes report the shared dependency at `/health`, so a broken cluster is pageable. */
  it("reports redis at /health on both processes", async () => {
    for (const relay of [nodeA, nodeB]) {
      const body = await (await fetch(`${relay.origin}/health`)).json();
      expect(body).toMatchObject({ status: "ok", checks: { redis: "up" } });
    }
  }, 60_000);
});

/**
 * The archive control plane (§6), driven by a TypeScript client against the running Go binary.
 *
 * ## Why this block cannot use the JSON fixture
 *
 * For the same reason the revocation and visibility blocks cannot: the archive plane's state is
 * *rows*. `SessionArchive`, `ArchiveChunk` and `ArchiveKeyWrap` are real tables the relay writes,
 * `Workspace.archiveEnabled` is a real column it reads, and `MachineFence` is what the whole plane
 * is coupled to. There is nothing to fake them with that would prove anything. So this block builds
 * a throwaway `cadre_api_test_*` database under exactly the rule the other two follow — the
 * configured `DATABASE_URL` is used only to reach the server and `CREATE DATABASE`, the relay is
 * pointed at the new one, and it is dropped afterwards.
 *
 * It additionally needs an **object store**, because two of the nine routes mint presigned URLs and
 * the only thing that can say a signature verifies is S3. It creates a bucket whose name carries a
 * per-run random suffix, and deletes it and its objects afterwards: no bucket another service is
 * using is read, written or removed. With no S3 credentials in the environment the block skips.
 *
 * ## The headline case
 *
 * `does not let a fenced writer address the holder's chunk` is spec 1c's defect, end to end and
 * through the real fence: writer A's uplink claims epoch 1 and A registers chunk 0; writer B's
 * uplink claims epoch 2, which fences A; B registers the *same* chunk index. The two object keys
 * differ, so A's still-valid presigned PUT cannot reach B's object — and that is asserted against
 * MinIO by uploading through A's stale URL and reading B's object back unchanged.
 */
const S3_ACCESS_KEY = process.env["S3_ACCESS_KEY_ID"];
const S3_SECRET = process.env["S3_SECRET_ACCESS_KEY"];
const S3_ENDPOINT = process.env["S3_ENDPOINT"] ?? "http://127.0.0.1:9000";
const ARCHIVE = REVOCATION
  && S3_ACCESS_KEY !== undefined && S3_ACCESS_KEY.trim() !== ""
  && S3_SECRET !== undefined && S3_SECRET.trim() !== "";

/** This block's own throwaway, so no two blocks fight over one database. */
const ARCHIVE_THROWAWAY = "cadre_api_test_go_archive";

describe.skipIf(!ARCHIVE)("the Go relay serves the archive control plane", () => {
  let relay: GoRelay;
  let database: EpochDatabase;
  let sign: (kind: "user" | "machine", id: string) => Promise<string>;
  let sql: (statement: string) => Promise<unknown>;
  let closeWriter: () => Promise<void>;
  let s3: import("@aws-sdk/client-s3").S3Client;
  let bucket: string;
  const clients: RawWsClient[] = [];

  const A_USER = "u-archive-owner";
  const A_ADMIN = "u-archive-admin";
  const A_STRANGER = "u-archive-stranger";
  const A_WORKSPACE = "ws-archive";
  const A_MACHINE = "m-archive";
  const A_SESSION = "s-archive";

  /** One authenticated REST call, decoded. */
  const call = async (
    method: string,
    path: string,
    userId: string,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const response = await fetch(`${relay.origin}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${await sign("user", userId)}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>) };
  };

  /** Raise the fence the only way anything may: a machine-authenticated uplink hello. */
  const claimLease = async (fenceEpoch: number, writerId: string): Promise<RawWsClient> => {
    const client = await RawWsClient.open(relay.url);
    clients.push(client);
    await client.hello(await sign("machine", A_MACHINE), `h-${writerId}`);
    client.send({
      type: "uplink",
      data: { type: "uplink.hello", sessions: [], capabilities: [], fenceEpoch, writerId },
    });
    await settle(400);
    return client;
  };

  /**
   * Seed a machine and a session on it.
   *
   * Each case that writes chunks gets its **own** machine, and that is not tidiness: the headline
   * case leaves `A_MACHINE`'s fence claimed at epoch 2, and the chunk routes are strict — a
   * registration against that machine presenting no lease is correctly refused
   * `lease_not_established` from then on. Sharing one machine would make every later case depend on
   * the order the headline ran in.
   */
  const seedMachineAndSession = async (machineId: string, sessionId: string): Promise<void> => {
    await sql(`INSERT INTO public."Machine" ("id", "publicKey", "name", "ownerUserId", "workspaceId")
               VALUES ('${machineId}', 'pk-${machineId}', '${machineId}', '${A_USER}', '${A_WORKSPACE}')
               ON CONFLICT ("id") DO NOTHING`);
    await sql(`INSERT INTO public."Session" ("id", "machineId", "status", "encryptedMeta", "updatedAt")
               VALUES ('${sessionId}', '${machineId}', 'running', '', CURRENT_TIMESTAMP)`);
  };

  beforeAll(async () => {
    const { S3Client, CreateBucketCommand } = await import("@aws-sdk/client-s3");
    database = await createEpochDatabase(ARCHIVE_THROWAWAY);
    await pushPrismaSchema(database.dsn, ARCHIVE_THROWAWAY);

    const { PrismaClient } = await import("@prisma/client");
    const writer = new PrismaClient({ datasourceUrl: database.prismaDsn });
    closeWriter = async () => await writer.$disconnect();
    sql = async (statement) => await writer.$executeRawUnsafe(statement);

    // The lattice, seeded as the REST routes would have left it. The owner has a recovery key,
    // without which `POST /archives` answers 412 rather than creating anything.
    for (const id of [A_USER, A_ADMIN, A_STRANGER]) {
      await sql(`INSERT INTO public."User" ("id", "displayName") VALUES ('${id}', '${id}')`);
    }
    await sql(`UPDATE public."User" SET "recoveryPublicKey" = 'owner-pk', "recoveryCodeWrap" = 'owner-wrap'
               WHERE "id" = '${A_USER}'`);
    await sql(`INSERT INTO public."Workspace" ("id", "name", "archiveEnabled", "orgRecoveryPublicKey")
               VALUES ('${A_WORKSPACE}', 'Archive', true, 'org-pk')`);
    await sql(`INSERT INTO public."WorkspaceMember" ("workspaceId", "userId", "role")
               VALUES ('${A_WORKSPACE}', '${A_USER}', 'member')`);
    await sql(`INSERT INTO public."WorkspaceMember" ("workspaceId", "userId", "role")
               VALUES ('${A_WORKSPACE}', '${A_ADMIN}', 'admin')`);
    await sql(`INSERT INTO public."Machine" ("id", "publicKey", "name", "ownerUserId", "workspaceId")
               VALUES ('${A_MACHINE}', 'pk-${A_MACHINE}', 'archive-box', '${A_USER}', '${A_WORKSPACE}')`);
    await sql(`INSERT INTO public."Session" ("id", "machineId", "status", "encryptedMeta", "updatedAt")
               VALUES ('${A_SESSION}', '${A_MACHINE}', 'running', '', CURRENT_TIMESTAMP)`);

    bucket = `cadre-go-conformance-${Math.random().toString(36).slice(2, 8)}`;
    s3 = new S3Client({
      endpoint: S3_ENDPOINT,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: { accessKeyId: S3_ACCESS_KEY as string, secretAccessKey: S3_SECRET as string },
    });
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));

    const directory = mkdtempSync(join(tmpdir(), "cadre-go-relay-archive-"));
    const jwksPath = join(directory, "jwks.json");
    const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
    writeFileSync(jwksPath, JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: KID, alg: "EdDSA", use: "sig" }] }));
    sign = (kind, id) =>
      new SignJWT({ kind })
        .setProtectedHeader({ alg: "EdDSA", kid: KID })
        .setSubject(id)
        .setIssuer(ISSUER)
        .setAudience(kind === "machine" ? MACHINE_AUDIENCE : USER_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);

    relay = await startGoRelay(jwksPath, "", {
      DATABASE_URL: database.dsn,
      CADRE_API_DB_SCHEMA: API_SCHEMA,
      S3_ENDPOINT,
      S3_REGION: "us-east-1",
      S3_ACCESS_KEY_ID: S3_ACCESS_KEY as string,
      S3_SECRET_ACCESS_KEY: S3_SECRET as string,
      S3_BUCKET: bucket,
    });
  }, 240_000);

  afterAll(async () => {
    for (const client of clients) client.close();
    clients.length = 0;
    await relay?.stop();
    if (s3 !== undefined) {
      const { DeleteBucketCommand, DeleteObjectCommand, ListObjectsV2Command } = await import("@aws-sdk/client-s3");
      // Objects first: S3 refuses to delete a bucket that is not empty. Only this run's bucket is
      // ever named here.
      const listed = await s3.send(new ListObjectsV2Command({ Bucket: bucket }));
      for (const object of listed.Contents ?? []) {
        await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: object.Key }));
      }
      await s3.send(new DeleteBucketCommand({ Bucket: bucket }));
      s3.destroy();
    }
    await closeWriter?.();
    await database?.drop();
  });

  it("creates and reads an archive, carrying both recovery keys", async () => {
    const created = await call("POST", "/archives", A_USER, {
      sessionId: A_SESSION, workspaceId: A_WORKSPACE, ownerUserId: A_USER,
      machineId: A_MACHINE, vendor: "claude",
    });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({
      sessionId: A_SESSION, workspaceId: A_WORKSPACE, ownerUserId: A_USER, machineId: A_MACHINE,
      vendor: "claude", status: "active", currentKeyId: 0, chunkCount: 0, totalBytes: 0,
      ownerRecoveryPublicKey: "owner-pk", orgRecoveryPublicKey: "org-pk",
    });

    // Creating it again hands back the same archive: a daemon whose response was lost retries, and
    // the vendor it names on the retry does not rewrite the row.
    const again = await call("POST", "/archives", A_USER, {
      sessionId: A_SESSION, workspaceId: A_WORKSPACE, ownerUserId: A_USER, vendor: "codex",
    });
    expect(again.status).toBe(200);
    expect(again.body["id"]).toBe(created.body["id"]);
    expect(again.body["vendor"]).toBe("claude");

    const read = await call("GET", `/archives/${A_SESSION}`, A_USER);
    expect(read.status).toBe(200);
    expect(read.body["id"]).toBe(created.body["id"]);

    // A user in nothing may not see it, and an unauthenticated caller holds no credential at all.
    expect((await call("GET", `/archives/${A_SESSION}`, A_STRANGER)).status).toBe(403);
    const unauthenticated = await fetch(`${relay.origin}/archives/${A_SESSION}`);
    expect(unauthenticated.status).toBe(401);
  }, 120_000);

  /**
   * The headline. Spec 1c's defect, through the real fence and the real object store.
   *
   * Drop the fence epoch from the object key in `packages/api/internal/relay/archive_s3.go` and
   * this goes red at the `not.toBe` below: both writers then compute
   * `ws/ws-archive/sess/s-archive/0-0.bin`, and A's stale upload replaces B's chunk.
   */
  it("does not let a fenced writer address the holder's chunk", async () => {
    const { GetObjectCommand } = await import("@aws-sdk/client-s3");
    await call("POST", "/archives", A_USER, {
      sessionId: A_SESSION, workspaceId: A_WORKSPACE, ownerUserId: A_USER,
      machineId: A_MACHINE, vendor: "claude",
    });

    // 1. Writer A's uplink claims epoch 1, and A registers chunk 0.
    await claimLease(1, "writer-a");
    const first = await call("POST", `/archives/${A_SESSION}/chunks`, A_USER, {
      index: 0, fenceEpoch: 1, writerId: "writer-a",
    });
    expect(first.status).toBe(200);
    expect(first.body["objectKey"]).toBe(`ws/${A_WORKSPACE}/sess/${A_SESSION}/0-e1-0.bin`);
    const writerAUrl = first.body["putUrl"] as string;

    // 2. The state dir turns up on a second host: writer B's uplink claims epoch 2.
    await claimLease(2, "writer-b");

    // A is now terminally fenced on the control plane — and that alone is not enough, because it
    // already holds a presigned URL.
    const refused = await call("POST", `/archives/${A_SESSION}/chunks`, A_USER, {
      index: 0, fenceEpoch: 1, writerId: "writer-a",
    });
    expect(refused.status).toBe(409);
    expect(refused.body["code"]).toBe("identity_fenced");

    // 3. B registers the same chunk index.
    const second = await call("POST", `/archives/${A_SESSION}/chunks`, A_USER, {
      index: 0, fenceEpoch: 2, writerId: "writer-b",
    });
    expect(second.status).toBe(200);
    expect(second.body["objectKey"]).toBe(`ws/${A_WORKSPACE}/sess/${A_SESSION}/0-e2-0.bin`);
    expect(second.body["objectKey"]).not.toBe(first.body["objectKey"]);

    // And in the object store: B uploads its chunk, A's stale URL still works — and lands
    // somewhere else, leaving B's ciphertext exactly as B wrote it.
    await fetch(second.body["putUrl"] as string, { method: "PUT", body: "writer-b ciphertext" });
    const staleUpload = await fetch(writerAUrl, { method: "PUT", body: "writer-a overwrite" });
    expect(staleUpload.status).toBe(200);

    const survived = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: second.body["objectKey"] as string }));
    expect(await survived.Body?.transformToString()).toBe("writer-b ciphertext");
  }, 120_000);

  it("round-trips a chunk through the presigned URLs it mints", async () => {
    const session = `${A_SESSION}-round-trip`;
    const machine = `${A_MACHINE}-round-trip`;
    await seedMachineAndSession(machine, session);
    const created = await call("POST", "/archives", A_USER, {
      sessionId: session, workspaceId: A_WORKSPACE, ownerUserId: A_USER,
      machineId: machine, vendor: "claude",
    });
    expect(created.status).toBe(200);

    // A key wrap for the epoch the chunk is written under, which is what a reader unwraps with.
    expect((await call("POST", `/archives/${session}/keywraps`, A_USER, {
      keyId: 0, recipient: "owner", boxed: "boxed-0", nonce: "n0", senderPublicKey: "pk",
    })).status).toBe(200);

    const registered = await call("POST", `/archives/${session}/chunks`, A_USER, { index: 0 });
    expect(registered.status).toBe(200);
    const upload = await fetch(registered.body["putUrl"] as string, { method: "PUT", body: "sealed transcript" });
    expect(upload.status).toBe(200);

    const confirmed = await call("PUT", `/archives/${session}/chunks/0`, A_USER, { nonce: "n", size: 17 });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toMatchObject({ index: 0, keyId: 0, nonce: "n", size: 17, confirmed: true });

    const contents = await call("GET", `/archives/${session}/contents`, A_USER);
    expect(contents.status).toBe(200);
    const chunks = contents.body["chunks"] as Array<Record<string, unknown>>;
    expect(chunks).toHaveLength(1);
    // The relay never handled a byte of this: it minted an address and the client did the rest.
    const downloaded = await fetch(chunks[0]!["getUrl"] as string);
    expect(await downloaded.text()).toBe("sealed transcript");

    const unwraps = contents.body["unwraps"] as Array<Record<string, unknown>>;
    expect(unwraps).toEqual([{ kind: "owner", boxed: "boxed-0", nonce: "n0", senderPublicKey: "pk", keyId: 0 }]);
    expect((contents.body["archive"] as Record<string, unknown>)["chunkCount"]).toBe(1);
  }, 120_000);

  /**
   * A rotation adds a wrap rather than replacing one, and `contents` hands back one unwrap per
   * epoch the chunks actually span — so a reader who held the key across the rotation can open the
   * whole transcript rather than only the part written after it.
   */
  it("hands back one unwrap per epoch after a rotation", async () => {
    const session = `${A_SESSION}-rotation`;
    const machine = `${A_MACHINE}-rotation`;
    await seedMachineAndSession(machine, session);
    await call("POST", "/archives", A_USER, {
      sessionId: session, workspaceId: A_WORKSPACE, ownerUserId: A_USER,
      machineId: machine, vendor: "claude",
    });

    const writeChunk = async (index: number, keyId: number): Promise<void> => {
      const registered = await call("POST", `/archives/${session}/chunks`, A_USER, { index, expectedKeyId: keyId });
      expect(registered.status).toBe(200);
      expect(registered.body["keyId"]).toBe(keyId);
      await fetch(registered.body["putUrl"] as string, { method: "PUT", body: `chunk-${index}` });
      expect((await call("PUT", `/archives/${session}/chunks/${index}`, A_USER, { nonce: "n", size: 7 })).status).toBe(200);
      expect((await call("POST", `/archives/${session}/keywraps`, A_USER, {
        keyId, recipient: "owner", boxed: `boxed-${keyId}`, nonce: "n", senderPublicKey: "pk",
      })).status).toBe(200);
    };

    await writeChunk(0, 0);
    const rotated = await call("POST", `/archives/${session}/rotate-key`, A_USER, { operationId: "op-1" });
    expect(rotated.status).toBe(200);
    expect(rotated.body["newKeyId"]).toBe(1);
    // A retry of the same operation returns the epoch the first attempt created rather than
    // burning another, so a lost response does not leave the archive at an epoch with no wrap.
    const retried = await call("POST", `/archives/${session}/rotate-key`, A_USER, { operationId: "op-1" });
    expect(retried.body["newKeyId"]).toBe(1);

    // A chunk sealed under the old epoch can no longer be registered: re-sealing is the only way
    // forward, and the relay says so rather than stamping it wrong.
    const stale = await call("POST", `/archives/${session}/chunks`, A_USER, { index: 1, expectedKeyId: 0 });
    expect(stale.status).toBe(409);
    expect(stale.body["code"]).toBe("key_epoch_changed");

    await writeChunk(1, 1);

    const contents = await call("GET", `/archives/${session}/contents`, A_USER);
    const unwraps = contents.body["unwraps"] as Array<Record<string, unknown>>;
    expect(unwraps.map((unwrap) => unwrap["keyId"])).toEqual([0, 1]);
    expect(unwraps.map((unwrap) => unwrap["boxed"])).toEqual(["boxed-0", "boxed-1"]);
  }, 120_000);

  /**
   * The fence's fail-open case, end to end: an archive that resolves no machine identity keeps the
   * **pre-F1 key shape**, so objects it already uploaded stay addressable.
   *
   * The machine's fence is live and claimed by this point — this archive simply has no `machineId`
   * and names a session that does not exist, which is what a pre-T4 archive whose session is gone
   * looks like.
   */
  it("keeps the pre-F1 object key for an archive that resolves no machine", async () => {
    const session = `${A_SESSION}-legacy`;
    const created = await call("POST", "/archives", A_USER, {
      sessionId: session, workspaceId: A_WORKSPACE, ownerUserId: A_USER, vendor: "claude",
    });
    expect(created.status).toBe(200);
    expect(created.body["machineId"]).toBeUndefined();

    const registered = await call("POST", `/archives/${session}/chunks`, A_USER, { index: 0 });
    expect(registered.status).toBe(200);
    expect(registered.body["objectKey"]).toBe(`ws/${A_WORKSPACE}/sess/${session}/0-0.bin`);
  }, 120_000);

  /** A confirmed chunk is immutable: re-registering it would overwrite sealed ciphertext. */
  it("refuses to re-register a confirmed chunk", async () => {
    const session = `${A_SESSION}-sealed`;
    await call("POST", "/archives", A_USER, {
      sessionId: session, workspaceId: A_WORKSPACE, ownerUserId: A_USER, vendor: "claude",
    });
    expect((await call("POST", `/archives/${session}/chunks`, A_USER, { index: 0 })).status).toBe(200);
    expect((await call("PUT", `/archives/${session}/chunks/0`, A_USER, { nonce: "n", size: 3 })).status).toBe(200);

    const again = await call("POST", `/archives/${session}/chunks`, A_USER, { index: 0 });
    expect(again.status).toBe(409);
    expect(again.body["code"]).toBe("chunk_already_confirmed");
  }, 120_000);

  /**
   * Archive settings live in `cadre-api` (§6) and are *enforced* here: a workspace with archiving
   * off refuses the write routes, and the settings route itself is not served by this binary.
   */
  it("enforces the workspace archive setting and does not serve the settings route", async () => {
    const session = `${A_SESSION}-disabled`;
    await call("POST", "/archives", A_USER, {
      sessionId: session, workspaceId: A_WORKSPACE, ownerUserId: A_USER, vendor: "claude",
    });
    await sql(`UPDATE public."Workspace" SET "archiveEnabled" = false WHERE "id" = '${A_WORKSPACE}'`);
    try {
      const refused = await call("POST", `/archives/${session}/chunks`, A_USER, { index: 0 });
      expect(refused.status).toBe(403);
      expect(refused.body["error"]).toBe("archive disabled for workspace");
    } finally {
      await sql(`UPDATE public."Workspace" SET "archiveEnabled" = true WHERE "id" = '${A_WORKSPACE}'`);
    }

    // The settings route belongs to `cadre-api`. This binary does not serve it, and says so with a
    // 404 rather than pretending to.
    const settings = await fetch(`${relay.origin}/workspaces/${A_WORKSPACE}/archive-settings`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${await sign("user", A_ADMIN)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ archiveEnabled: true }),
    });
    expect(settings.status).toBe(404);
  }, 120_000);
});
