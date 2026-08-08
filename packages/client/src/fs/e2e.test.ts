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
async function connect(options: { chunkBytes?: number } = {}) {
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
  server = new TransportServer(fsHost(manager));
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

  it("pipelines: 300 stats concurrently cost far less than 300 round trips in sequence", async () => {
    const root = join(dir, "many");
    await mkdir(root, { recursive: true });
    const paths = Array.from({ length: 300 }, (_, i) => join(root, `f${i}.txt`));
    await Promise.all(paths.map((p, i) => writeFile(p, `file ${i}`)));

    const { client } = await connect();

    const startSequential = performance.now();
    for (const path of paths) await client.stat("local", path);
    const sequential = performance.now() - startSequential;

    const startPipelined = performance.now();
    await Promise.all(paths.map((path) => client.stat("local", path)));
    const pipelined = performance.now() - startPipelined;

    // Measured here across four runs: 157-174 ms sequential (~0.55 ms per stat) against 43-52 ms
    // pipelined (~0.16 ms), a 3.3-3.9x gap on a loopback socket with a real daemon at both ends.
    // The assertion is deliberately loose - a loaded CI box is slower at both - but a client that
    // serialized its requests could not pass it, and that is the regression this guards
    // (decisions doc §2.1, which measured 234 ms vs 53 ms for 2000).
    console.info(`[fs e2e] 300 stats: sequential ${sequential.toFixed(1)} ms, pipelined ${pipelined.toFixed(1)} ms`);
    expect(pipelined).toBeLessThan(sequential / 2);
  });
});
