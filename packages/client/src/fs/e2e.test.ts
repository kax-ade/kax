/**
 * The client's filesystem seam against a **real daemon**, over a real WebSocket.
 *
 * The fakes elsewhere in this directory prove the client's own logic; this proves the two halves
 * agree - that the commands, the binary framing, the errno mapping and the chunk accounting are the
 * ones `packages/daemon` actually speaks. It is the test that would have caught a rename of a field
 * on either side.
 *
 * Runs in the **node** environment (`environmentMatchGlobs` in `vite.config.ts` matches
 * `**\/e2e.test.ts`), because it starts a `ws` server and touches a temp directory.
 */

import { describe, it, expect, afterEach, beforeAll, afterAll } from "vitest";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FsAuthorizer, FsManager, isFsCommand } from "cadred";
import { TransportServer, type ReplyContext, type SessionHost } from "@cadre/transport";
import { createEngine } from "../engine/engine.js";
import { createDaemonFsClient } from "./daemonClient.js";
import { createDaemonFileSystem } from "./daemon.js";

/** A daemon that answers filesystem commands and nothing else. */
function fsHost(fs: FsManager): SessionHost {
  return {
    handle(command, ctx: ReplyContext) {
      if (isFsCommand(command)) void fs.handle(command, ctx);
      else if (command.type === "request.cancel") fs.cancel(command, ctx);
    },
    handleBinary(frame, ctx) {
      fs.handleBinary(frame, ctx);
    },
    onEvent() {
      return () => {};
    },
  };
}

/**
 * The same daemon, but with every reply held until {@link Gate.release} - which makes concurrency
 * *observable* rather than something to infer from a stopwatch.
 *
 * While the gate is shut, a request that has reached `handle` and not been answered is by
 * definition in flight, so "how many were outstanding at once" is a count this host can simply
 * take. See the pipelining test below for why that replaced a wall-clock ratio (issue #53).
 */
interface Gate {
  host: SessionHost;
  /** Command types received, in arrival order. */
  readonly arrived: string[];
  /** Replies the daemon produced and the gate is sitting on. Non-zero only while shut. */
  readonly held: number;
  /**
   * Resolves once `count` commands have arrived **and** `count` replies are held - i.e. the daemon
   * has taken all of them on at once and the client has been given none of the answers.
   */
  saturated(count: number, timeoutMs?: number): Promise<void>;
  release(): void;
}

function gatedFsHost(fs: FsManager): Gate {
  const inner = fsHost(fs);
  const arrived: string[] = [];
  const pending: (() => void)[] = [];
  const waiters = new Set<() => void>();
  let open = false;
  const notify = () => {
    for (const waiter of [...waiters]) waiter();
  };

  const gate: Gate = {
    host: {
      ...inner,
      handle(command, ctx: ReplyContext) {
        arrived.push(command.type);
        notify();
        inner.handle(command, {
          ...ctx,
          reply(event) {
            if (open) ctx.reply(event);
            else {
              pending.push(() => ctx.reply(event));
              notify();
            }
          },
        });
      },
    },
    arrived,
    get held() {
      return pending.length;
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
      const reached = () => arrived.length >= count && pending.length >= count;
      if (reached()) return;
      await new Promise<void>((resolve, reject) => {
        const waiter = () => {
          if (!reached()) return;
          clearTimeout(timer);
          waiters.delete(waiter);
          resolve();
        };
        const timer = setTimeout(() => {
          waiters.delete(waiter);
          reject(
            new Error(
              `${arrived.length} of ${count} commands reached the daemon and ${pending.length} were answered`,
            ),
          );
        }, timeoutMs);
        waiters.add(waiter);
      });
    },
    release() {
      open = true;
      for (const send of pending.splice(0)) send();
    },
  };
  return gate;
}

let dir = "";
let server: TransportServer | undefined;
let engine: ReturnType<typeof createEngine> | undefined;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cadre-fs-e2e-"));
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

afterEach(async () => {
  await engine?.disconnect();
  engine = undefined;
  await server?.stop();
  server = undefined;
});

/** Boot a daemon + a connected client seam for `machineId`. `chunkBytes` forces multi-chunk reads. */
async function connect(options: { chunkBytes?: number; host?: (fs: FsManager) => SessionHost } = {}) {
  const manager = new FsManager({
    ...(options.chunkBytes === undefined ? {} : { chunkBytes: options.chunkBytes }),
    log: () => {},
    /**
     * **Without this every root-scoped operation is refused** with `denied: "no-policy"` - stat,
     * read, write, mkdir, delete and rename - while `fs.listDir`/`fs.roots` keep working. That is
     * the daemon's deliberate deny-by-default (D2), and it is also what `packages/cli/src/host.ts`
     * ships today: `new FsManager()`, no authorizer. So a real `cadred` browses but cannot open a
     * file, and closing that is a composition-root change outside this package.
     */
    authorizer: new FsAuthorizer({
      roots: () => [{ id: "r-1", kind: "project", path: dir }],
      roleFor: () => "owner",
    }),
  });
  server = new TransportServer((options.host ?? fsHost)(manager));
  await server.start();
  engine = createEngine();
  await engine.connect(`ws://127.0.0.1:${server.port}`);
  const client = createDaemonFsClient(engine, { timeoutMs: 15_000 });
  return { client, fs: createDaemonFileSystem(client, "local"), manager };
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
  });

  it("reads a file that spans several binary frames, byte for byte", async () => {
    const root = join(dir, "big");
    await mkdir(root, { recursive: true });
    // 300 KiB of non-repeating text, so a dropped or reordered chunk cannot go unnoticed.
    const content = Array.from({ length: 12_000 }, (_, i) => `line ${i} ${"x".repeat(15)}`).join("\n");
    const path = join(root, "big.txt");
    await writeFile(path, content);

    const { client, fs } = await connect({ chunkBytes: 64 * 1024 });
    const raw = await client.readFile("local", path);
    expect(raw.bytes.byteLength).toBe(Buffer.byteLength(content));
    await expect(fs.readFile(path)).resolves.toBe(content);
  });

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
  });

  it("creates, renames and deletes", async () => {
    const root = join(dir, "mutations");
    const { fs } = await connect();
    await fs.mkdir(join(root, "nested"));
    await fs.writeFile(join(root, "nested", "a.txt"), "a");
    await fs.rename(join(root, "nested", "a.txt"), join(root, "nested", "b.txt"), { overwrite: false });
    await expect(fs.readFile(join(root, "nested", "b.txt"))).resolves.toBe("a");
    await fs.delete(join(root, "nested"), { recursive: true });
    await expect(fs.stat(join(root, "nested"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("carries the daemon's own errno for a missing file", async () => {
    const { fs } = await connect();
    await expect(fs.readFile(join(dir, "nope", "missing.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("cancels an in-flight read: the daemon acknowledges and the caller is released", async () => {
    const root = join(dir, "cancel");
    await mkdir(root, { recursive: true });
    const path = join(root, "big.bin");
    await writeFile(path, "y".repeat(2 * 1024 * 1024));

    const { client } = await connect({ chunkBytes: 16 * 1024 });
    const controller = new AbortController();
    const read = client.readFile("local", path, { signal: controller.signal });
    controller.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
  });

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
   * So the claim is made directly instead. The daemon holds every reply, and the test waits until
   * all 300 commands have arrived with **none** of them answered - a state a client that awaited
   * each request in turn can never reach, at any speed, because its second command is not sent
   * until the first is answered and the first answer is being held. Then the gate opens and every
   * promise resolves with the right file, so the pipeline is proved to carry results and not just
   * requests.
   *
   * The speedup itself is still measured and printed, because a regression in it is worth seeing -
   * it is just no longer a gate. Measured here: 157-174 ms sequential against 43-52 ms pipelined
   * (decisions doc §2.1, which measured 234 ms vs 53 ms for 2000).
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

    let gate: Gate | undefined;
    const { client } = await connect({
      host: (fs) => {
        gate = gatedFsHost(fs);
        return gate.host;
      },
    });

    const stats = Promise.all(paths.map((path) => client.stat("local", path)));
    // Attached now, dropped later: if an assertion below throws, `afterEach` disconnects with 300
    // requests still pending and every one of them rejects. Without a handler already on the
    // promise, node reports those as unhandled rejections and vitest blames them instead of
    // printing the assertion that actually failed.
    stats.catch(() => undefined);
    await gate!.saturated(paths.length);

    // The whole point: 300 commands taken on at once, 300 answers computed, none delivered.
    expect(gate!.arrived).toHaveLength(paths.length);
    expect(gate!.arrived.every((type) => type === "fs.stat")).toBe(true);
    expect(gate!.held).toBe(paths.length);

    gate!.release();
    const results = await stats;
    expect(results).toHaveLength(paths.length);
    // Correlated, not merely counted: every file has its own size, so a client that matched
    // replies to requests by arrival order rather than by `requestId` fails here.
    expect(results.map((r) => r.size)).toEqual(paths.map((_, i) => i + 1));
    // The 30 s budget is for the gate's own diagnostic, which has to be able to fire before vitest
    // gives up; the healthy path takes a few milliseconds. See `Gate.saturated`.
  }, 30_000);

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
      `[fs e2e] 300 stats: sequential ${sequential.toFixed(1)} ms, pipelined ${pipelined.toFixed(1)} ms ` +
        `(${(sequential / pipelined).toFixed(1)}x; not asserted - see issue #53)`,
    );
    // The timings are the output; this is here so the run is not measuring 300 rejected promises
    // or 300 copies of the same stat, which would make the number meaningless as well as ungated.
    expect(results.map((r) => r.size)).toEqual(paths.map((_, i) => i + 1));
  });
});
