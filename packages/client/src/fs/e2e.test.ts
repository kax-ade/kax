/**
 * The client's filesystem seam against a **real daemon**, over a real WebSocket.
 *
 * The fakes elsewhere in this directory prove the client's own logic; this proves the two halves
 * agree - that the commands, the binary framing, the errno mapping and the chunk accounting are the
 * ones `cadred` actually speaks. It is the test that would have caught a rename of a field on
 * either side.
 *
 * The daemon is the **Rust binary in its own process** (`test-support/rust-daemon.ts`). Two things
 * that used to be constructor arguments are therefore expressed differently, and both are now
 * closer to what ships:
 *
 * - **The grant.** This file used to hand `FsManager` an `FsAuthorizer` whose roots were a literal
 *   `[{ id: "r-1", kind: "project", path: dir }]`. A real daemon derives its roots from the objects
 *   it has ids for, so the temp directory is registered the way a user registers one — `project.add`
 *   over the socket — and everything under it is granted as a consequence. Deny-by-default (D2) is
 *   unchanged and still the reason this step exists: without it every root-scoped operation is
 *   refused `no-policy` while `fs.listDir`/`fs.roots` keep working.
 * - **The chunk size.** `chunkBytes` was a constructor option used to force multi-frame reads out
 *   of a small file. Out of process the daemon's own 1 MiB is what ships, so the file is made
 *   bigger than one chunk instead of the chunk made smaller than the file. The claim is the same
 *   and the number under test is now the shipping one.
 *
 * Runs in the **node** environment (`environmentMatchGlobs` in `vite.config.ts` matches
 * `**\/e2e.test.ts`), because it starts a daemon process and touches a temp directory.
 */

import { describe, it, expect, afterEach, beforeAll, afterAll } from "vitest";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, WebSocket as NodeWebSocket, type RawData } from "ws";
import { DAEMON_TEST_TIMEOUT_MS, helloFor, startDaemon, type RunningDaemon } from "../test-support/rust-daemon.js";
import { createEngine } from "../engine/engine.js";
import { createDaemonFsClient } from "./daemonClient.js";
import { createDaemonFileSystem } from "./daemon.js";

/**
 * The daemon, with every reply held until {@link Gate.release} - which makes concurrency
 * *observable* rather than something to infer from a stopwatch.
 *
 * While the gate is shut, a request that has reached the daemon and not been answered is by
 * definition in flight, so "how many were outstanding at once" is a count this proxy can simply
 * take. See the pipelining test below for why that replaced a wall-clock ratio (issue #53).
 *
 * **A proxy rather than a wrapped `SessionHost`.** The daemon used to be an object in this process,
 * so holding its replies was a matter of decorating `ctx.reply`. It is a process now, so the same
 * observation is made where it is still available: on the wire. Every frame is forwarded verbatim
 * and immediately in the client-to-daemon direction, so "arrived" still means "the client put it on
 * the wire without waiting", and replies are what the gate sits on.
 */
interface Gate {
  /** What the client dials instead of the daemon. */
  url: string;
  /** Command types received, in arrival order. */
  readonly arrived: string[];
  /**
   * **Filesystem** replies the daemon produced and the gate is sitting on. Non-zero only while shut.
   *
   * Counted by type rather than by frame, because the gate holds *everything* — a roster, a
   * lifecycle broadcast or an unsolicited event would otherwise be counted as an answer to one of
   * the 300 stats, which makes an exact `toBe(300)` a coin flip against a daemon that says anything
   * else at the wrong moment.
   */
  readonly held: number;
  /** Binary frames the daemon sent, whatever the gate did with them. */
  readonly binaryFramesOut: number;
  /**
   * Resolves once `count` commands have arrived **and** `count` replies are held - i.e. the daemon
   * has taken all of them on at once and the client has been given none of the answers.
   */
  saturated(count: number, timeoutMs?: number): Promise<void>;
  release(): void;
  close(): Promise<void>;
}

async function gatedProxy(target: string): Promise<Gate> {
  const arrived: string[] = [];
  const pending: (() => void)[] = [];
  const waiters = new Set<() => void>();
  /** How many of `pending` are `fs.*.result` answers rather than something the daemon volunteered. */
  let heldFsReplies = 0;
  let binaryFramesOut = 0;
  let open = false;
  const notify = () => {
    for (const waiter of [...waiters]) waiter();
  };

  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((ready) => server.once("listening", ready));
  const sockets = new Set<NodeWebSocket>();

  server.on("connection", (downstream: NodeWebSocket) => {
    const upstream = new NodeWebSocket(target);
    sockets.add(downstream);
    sockets.add(upstream);
    /**
     * Frames the client wrote before the upstream socket finished opening. Buffered rather than
     * dropped, or the proxy would change the ordering it exists to observe.
     *
     * **The flag travels with the frame.** `ws` sends a `Buffer` as a *binary* frame unless told
     * otherwise, so replaying a queued text command without it puts JSON on the wire as bytes: the
     * daemon hands it to its binary decoder, finds no frame magic, and drops it. Every command is
     * then "sent" and none is ever answered — which is exactly what a machine slow enough to open
     * the client's socket before the proxy's produced.
     */
    const queued: { data: RawData; isBinary: boolean }[] = [];
    let live = false;
    upstream.on("open", () => {
      live = true;
      for (const frame of queued.splice(0)) upstream.send(frame.data as Buffer, { binary: frame.isBinary });
    });
    downstream.on("message", (data: RawData, isBinary: boolean) => {
      if (!isBinary) {
        const command = JSON.parse(data.toString()) as { type?: string; token?: string };
        if (command.type !== undefined) arrived.push(command.type);
        notify();
        /*
          The gate presents the daemon's loopback token itself, as \`interceptingProxy\` in
          rust-daemon.ts does. A client never sends the token through it: the daemon proves its
          identity over the port the client dialled (#995 §1), so a listener on another port --
          which is what this gate is -- cannot pass that proof on, and the client would rightly
          refuse to hand it the token.
        */
        if (command.type === "client.hello" && command.token === undefined) {
          const token = helloFor(target, "", "").token;
          if (token !== undefined) data = Buffer.from(JSON.stringify({ ...command, token }));
        }
      }
      if (live) upstream.send(data as Buffer, { binary: isBinary });
      else queued.push({ data, isBinary });
    });
    upstream.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) binaryFramesOut += 1;
      else if (String((JSON.parse(data.toString()) as { type?: string }).type).startsWith("fs.")) {
        heldFsReplies += 1;
      }
      const deliver = () => downstream.send(data as Buffer, { binary: isBinary });
      if (open) deliver();
      else {
        pending.push(deliver);
        notify();
      }
    });
    const bothDown = () => {
      downstream.close();
      upstream.close();
    };
    downstream.on("close", bothDown);
    upstream.on("close", bothDown);
    upstream.on("error", bothDown);
  });

  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  return {
    url: `ws://127.0.0.1:${port}`,
    arrived,
    get held() {
      return heldFsReplies;
    },
    get binaryFramesOut() {
      return binaryFramesOut;
    },
    /**
     * The bound here is a **liveness** bound, not a performance one: a client that serialised its
     * requests would sit behind the shut gate forever, so the healthy case (every command already
     * on the wire, single-digit milliseconds) and the failing case (never) are separated by
     * infinity rather than by a threshold. A slow machine cannot cross that.
     *
     * It exists only so the failure carries the counts. It must therefore stay *below* the
     * enclosing test's own timeout, or vitest kills the test first and the diagnostic is never
     * printed - which is why the caller passes both.
     */
    async saturated(count, timeoutMs = 20_000) {
      const fsCommands = () => arrived.filter((type) => type.startsWith("fs.")).length;
      const reached = () => fsCommands() >= count && heldFsReplies >= count;
      if (reached()) return;
      await new Promise<void>((done, reject) => {
        const waiter = () => {
          if (!reached()) return;
          clearTimeout(timer);
          waiters.delete(waiter);
          done();
        };
        const timer = setTimeout(() => {
          waiters.delete(waiter);
          reject(
            new Error(`${fsCommands()} of ${count} commands reached the daemon and ${heldFsReplies} were answered`),
          );
        }, timeoutMs);
        waiters.add(waiter);
      });
    },
    release() {
      open = true;
      for (const send of pending.splice(0)) send();
    },
    async close() {
      for (const socket of sockets) socket.close();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

let dir = "";
let daemon: RunningDaemon | undefined;
let gate: Gate | undefined;
let engine: ReturnType<typeof createEngine> | undefined;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cadre-fs-e2e-"));
  daemon = await startDaemon();
  // The grant, made the way a user makes one. Everything this suite touches lives under `dir`.
  await addProject(daemon.url, dir);
}, DAEMON_TEST_TIMEOUT_MS);

afterAll(async () => {
  await daemon?.stop();
  daemon = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
});

afterEach(async () => {
  await engine?.disconnect();
  engine = undefined;
  await gate?.close();
  gate = undefined;
});

/** Register a directory as a project, and wait for the daemon to say it did. */
async function addProject(url: string, path: string): Promise<void> {
  await new Promise<void>((done, fail) => {
    const socket = new WebSocket(url);
    const give = setTimeout(() => fail(new Error(`the daemon never answered project.add for ${path}`)), 20_000);
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify(helloFor(url, "fs-e2e", "fs e2e")));
      socket.send(JSON.stringify({ type: "project.add", machineId: "local", path, requestId: "fs-e2e-add" }));
    });
    socket.addEventListener("message", (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as {
        type?: string;
        message?: string;
        change?: string;
        project?: { path?: string };
      };
      // Correlated on the *project*, not merely on the event type: `project.lifecycle` also carries
      // removals and worktree churn, and resolving on the first one would let the suite start
      // before the root it needs is granted.
      if (message.type === "project.lifecycle" && message.change === "added" && message.project?.path === path) {
        clearTimeout(give);
        socket.close();
        done();
      } else if (message.type === "error") {
        clearTimeout(give);
        socket.close();
        fail(new Error(`project.add was refused: ${message.message ?? "(no message)"}`));
      }
    });
    socket.addEventListener("error", () => {
      clearTimeout(give);
      fail(new Error("could not reach the daemon to register the project"));
    });
  });
}

/**
 * A connected client seam for `machineId`. `through` dials a gate instead of the daemon.
 *
 * `timeoutMs` is the *client's* per-request deadline, and it has to be stated by the caller because
 * one test deliberately stops answering: while the gate holds all 300 replies, every one of those
 * requests is ticking toward this deadline. In process that window was a millisecond; against a
 * daemon process on a machine running the rest of the suite it is not, and a client deadline that
 * fires first turns "the pipeline was proved" into `ETIMEDOUT` on `f0.txt`.
 */
async function connect(options: { through?: string; timeoutMs?: number } = {}) {
  engine = createEngine();
  // A direct dial carries the daemon's loopback token (#746), and the transport sends it only once the
  // daemon has proved itself (#995 §1). A gated dial sends no token -- the gate adds it upstream --
  // because a listener on the gate's port cannot prove it is the daemon, by design.
  const hello = () => (options.through === undefined
    ? helloFor(daemon!.url, "fs-e2e", "fs e2e")
    : { type: "client.hello" as const, userId: "fs-e2e", name: "fs e2e" });
  await engine.connect(options.through ?? daemon!.url, { handshake: hello });
  const client = createDaemonFsClient(engine, { timeoutMs: options.timeoutMs ?? 15_000 });
  return { client, fs: createDaemonFileSystem(client, "local") };
}

describe("the daemon-backed seam, end to end", () => {
  it("lists a directory with the stat already folded in", async () => {
    const root = join(dir, "listing");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "a.ts"), "export const a = 1;\n");
    const { fs } = await connect();

    const entries = await fs.readDir(root);
    expect(entries.map((e) => e.name)).toEqual(["src", "a.ts"]); // directories first, then by name
    const file = entries.find((e) => e.name === "a.ts")!;
    expect(file.size).toBe(20);
    expect(typeof file.mtime).toBe("number");
  }, DAEMON_TEST_TIMEOUT_MS);

  it("reads a file that spans several binary frames, byte for byte", async () => {
    const root = join(dir, "big");
    await mkdir(root, { recursive: true });
    // Over 3 MiB of non-repeating text, so a dropped or reordered chunk cannot go unnoticed.
    const content = Array.from({ length: 120_000 }, (_, i) => `line ${i} ${"x".repeat(15)}`).join("\n");
    const path = join(root, "big.txt");
    await writeFile(path, content);

    /**
     * Counted, not inferred from the size.
     *
     * `chunkBytes: 64 KiB` used to *force* several frames out of a small file. Out of process the
     * chunk size is the daemon's own, so the file is made bigger instead — but "3 MiB against a
     * 1 MiB chunk" is a claim about a number this test cannot see, and a daemon that regressed to
     * one frame per file would satisfy every byte-for-byte assertion below. The proxy counts the
     * frames that actually crossed, which is the property `chunkBytes` was standing in for.
     */
    gate = await gatedProxy(daemon!.url);
    gate.release();
    const { client, fs } = await connect({ through: gate.url });
    const raw = await client.readFile("local", path);
    expect(raw.bytes.byteLength).toBe(Buffer.byteLength(content));
    expect(gate.binaryFramesOut, "the payload arrived as one frame; reassembly was never exercised")
      .toBeGreaterThan(1);
    await expect(fs.readFile(path)).resolves.toBe(content);
  }, DAEMON_TEST_TIMEOUT_MS);

  /**
   * #1376: a 13.8 MB GIF in a chat drew "could not load this image". The chat tile reads its bytes
   * through exactly this call, so this is the reporter's file size through the shipping chunk size,
   * read as bytes rather than text - a GIF is not UTF-8, which `readFile` would refuse.
   */
  it("reads a 13.8 MB binary file through readFileBytes, byte for byte", async () => {
    const root = join(dir, "large-gif");
    await mkdir(root, { recursive: true });
    const bytes = new Uint8Array(13_800_000);
    bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]); // "GIF89a"
    for (let i = 6; i < bytes.length; i += 1) bytes[i] = (i * 2654435761) >>> 24;
    const path = join(root, "walk-full-sequence.gif");
    await writeFile(path, bytes);
    const { fs } = await connect();

    const read = await fs.readFileBytes!(path);
    expect(read.byteLength).toBe(bytes.byteLength);
    expect(Buffer.from(read).equals(Buffer.from(bytes))).toBe(true);
  }, DAEMON_TEST_TIMEOUT_MS);

  it("writes a file back through binary frames, including an empty one", async () => {
    const root = join(dir, "writes");
    await mkdir(root, { recursive: true });
    const { fs } = await connect();

    const target = join(root, "out.txt");
    await fs.writeFile(target, "hello from the client\n");
    expect(await readFile(target, "utf8")).toBe("hello from the client\n");

    const empty = join(root, "empty.txt");
    await fs.writeFile(empty, "");
    expect(await readFile(empty, "utf8")).toBe("");
  }, DAEMON_TEST_TIMEOUT_MS);

  it("creates, renames and deletes", async () => {
    const root = join(dir, "mutations");
    const { fs } = await connect();
    await fs.mkdir(join(root, "nested"));
    await fs.writeFile(join(root, "nested", "a.txt"), "a");
    await fs.rename(join(root, "nested", "a.txt"), join(root, "nested", "b.txt"), { overwrite: false });
    await expect(fs.readFile(join(root, "nested", "b.txt"))).resolves.toBe("a");
    await fs.delete(join(root, "nested"), { recursive: true });
    await expect(fs.stat(join(root, "nested"))).rejects.toMatchObject({ code: "ENOENT" });
  }, DAEMON_TEST_TIMEOUT_MS);

  it("carries the daemon's own errno for a missing file", async () => {
    const { fs } = await connect();
    await expect(fs.readFile(join(dir, "nope", "missing.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  }, DAEMON_TEST_TIMEOUT_MS);

  it("cancels an in-flight read: the daemon acknowledges and the caller is released", async () => {
    const root = join(dir, "cancel");
    await mkdir(root, { recursive: true });
    const path = join(root, "big.bin");
    await writeFile(path, "y".repeat(8 * 1024 * 1024));

    const { client } = await connect();
    const controller = new AbortController();
    const read = client.readFile("local", path, { signal: controller.signal });
    controller.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
  }, DAEMON_TEST_TIMEOUT_MS);

  /**
   * The guarantee `daemonClient.ts` is built on: a request is one independent promise, so 300 of
   * them are 300 messages on the wire before the first answer comes back - not 300 round trips.
   *
   * This used to be asserted as `pipelined < sequential / 2`, a ratio between two wall-clock
   * measurements. It measured 4.5x here and 1.9x on a CI runner, where it failed a pull request
   * that had not touched this file (issue #53). The number was never the claim: scheduling noise
   * on a shared box compresses both figures toward each other, and a ratio that survives that says
   * nothing about the client.
   *
   * So the claim is made directly instead. The gate holds every reply, and the test waits until
   * all 300 commands have arrived with **none** of them answered - a state a client that awaited
   * each request in turn can never reach, at any speed, because its second command is not sent
   * until the first is answered and the first answer is being held. Then the gate opens and every
   * promise resolves with the right file, so the pipeline is proved to carry results and not just
   * requests.
   */
  it("pipelines: every stat is in flight at the daemon before any of them is answered", async () => {
    const root = join(dir, "many");
    await mkdir(root, { recursive: true });
    const paths = Array.from({ length: 300 }, (_, i) => join(root, `f${i}.txt`));
    // A different *length* per file, not merely different content: the size is what comes back in
    // the stat, so 300 distinct sizes make each reply identifiable and the check below a real
    // permutation test. `file ${i}` would have given three lengths for 300 files, under which a
    // client matching replies by arrival order could shuffle within a length and still pass.
    await Promise.all(paths.map((p, i) => writeFile(p, "x".repeat(i + 1))));

    gate = await gatedProxy(daemon!.url);
    const { client } = await connect({ through: gate.url, timeoutMs: 90_000 });

    const stats = Promise.all(paths.map((path) => client.stat("local", path)));
    // Attached now, dropped later: if an assertion below throws, `afterEach` disconnects with 300
    // requests still pending and every one of them rejects. Without a handler already on the
    // promise, node reports those as unhandled rejections and vitest blames them instead of
    // printing the assertion that actually failed.
    stats.catch(() => undefined);
    await gate.saturated(paths.length, 60_000);

    // The whole point: 300 commands taken on at once, 300 answers computed, none delivered.
    const fsCommands = gate.arrived.filter((type) => type.startsWith("fs."));
    expect(fsCommands).toHaveLength(paths.length);
    expect(fsCommands.every((type) => type === "fs.stat")).toBe(true);
    expect(gate.held).toBe(paths.length);

    gate.release();
    const results = await stats;
    expect(results).toHaveLength(paths.length);
    // Correlated, not merely counted: every file has its own size, so a client that matched
    // replies to requests by arrival order rather than by `requestId` fails here.
    expect(results.map((r) => r.size)).toEqual(paths.map((_, i) => i + 1));
    // Three deadlines, in the order they must fire: the gate's 60 s diagnostic, then the client's
    // 90 s, then vitest's. Reversed, the run reports `ETIMEDOUT` on one arbitrary file instead of
    // the counts that say which half stopped. The healthy path takes a few hundred milliseconds.
  }, 120_000);

  /**
   * Reported, not asserted: the figure that used to gate CI (issue #53). It is printed so a real
   * pipelining regression stays visible in the run log, and it fails nothing, because the property
   * it approximates is now enforced above by observation instead of by the clock.
   */
  it("reports the cost of 300 stats in sequence against 300 pipelined", async () => {
    const root = join(dir, "measured");
    await mkdir(root, { recursive: true });
    const paths = Array.from({ length: 300 }, (_, i) => join(root, `f${i}.txt`));
    await Promise.all(paths.map((p, i) => writeFile(p, "x".repeat(i + 1))));

    const { client } = await connect();

    const startSequential = performance.now();
    for (const path of paths) await client.stat("local", path);
    const sequential = performance.now() - startSequential;

    const startPipelined = performance.now();
    const results = await Promise.all(paths.map((path) => client.stat("local", path)));
    const pipelined = performance.now() - startPipelined;

    console.info(
      `[fs e2e] 300 stats: sequential ${sequential.toFixed(1)} ms, pipelined ${pipelined.toFixed(1)} ms `
        + `(${(sequential / pipelined).toFixed(1)}x; not asserted - see issue #53)`,
    );
    // The timings are the output; this is here so the run is not measuring 300 rejected promises
    // or 300 copies of the same stat, which would make the number meaningless as well as ungated.
    expect(results.map((r) => r.size)).toEqual(paths.map((_, i) => i + 1));
  }, DAEMON_TEST_TIMEOUT_MS);
});
