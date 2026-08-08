import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FS_READ_CHUNK, FS_WRITE_CHUNK, type BinaryFrameHeaderMsg, type DaemonEventMsg, type Role } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { FsAuthorizer, type FsRootGrant } from "./authorizer.js";
import { FsManager } from "./fs-manager.js";

let tmp: string;
let root: string;
let outside: string;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "cadre-fsops-"));
  root = join(tmp, "project");
  outside = join(tmp, "elsewhere");
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(root, "a.txt"), "hello");
  await writeFile(join(outside, "secret.txt"), "classified");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** A reply channel that records both text events and binary frames. */
function makeCtx(connectionId = "conn-1", identity?: { userId: string; name: string }): ReplyContext & {
  events: DaemonEventMsg[];
  frames: { header: BinaryFrameHeaderMsg; payload: Uint8Array }[];
} {
  const events: DaemonEventMsg[] = [];
  const frames: { header: BinaryFrameHeaderMsg; payload: Uint8Array }[] = [];
  return {
    connectionId,
    ...(identity ? { identity } : {}),
    events, frames,
    reply: (event) => { events.push(event); },
    replyBinary: (header, payload) => { frames.push({ header, payload: Uint8Array.from(payload) }); },
  };
}

function manager(opts: { role?: Role | undefined; roots?: FsRootGrant[]; policy?: boolean } = {}): FsManager {
  if (opts.policy === false) return new FsManager({});
  const grants = opts.roots ?? [{ id: "p1", kind: "project" as const, path: root }];
  return new FsManager({
    authorizer: new FsAuthorizer({
      roots: () => grants,
      roleFor: () => ("role" in opts ? opts.role : "owner"),
    }),
  });
}

const M = "m1";
type Any = Record<string, unknown>;
const last = (ctx: { events: DaemonEventMsg[] }, type: string): Any =>
  [...ctx.events].reverse().find((e) => e.type === type) as unknown as Any;

describe("fs.stat", () => {
  it("returns size, isDir and timestamps for a file inside a root", async () => {
    const ctx = makeCtx();
    await manager().handle({ type: "fs.stat", machineId: M, path: join(root, "a.txt"), requestId: "r1" }, ctx);
    const r = last(ctx, "fs.stat.result");
    expect(r.error).toBeUndefined();
    expect(r.stat).toMatchObject({ size: 5, isDir: false });
    expect((r.stat as Any).mtime).toBeGreaterThan(0);
    expect((r.stat as Any).ctime).toBeGreaterThan(0);
  });

  it("reports a directory as isDir", async () => {
    const ctx = makeCtx();
    await manager().handle({ type: "fs.stat", machineId: M, path: root, requestId: "r1" }, ctx);
    expect((last(ctx, "fs.stat.result").stat as Any).isDir).toBe(true);
  });

  it("returns a structured ENOENT for a missing file inside a root", async () => {
    const ctx = makeCtx();
    await manager().handle({ type: "fs.stat", machineId: M, path: join(root, "nope"), requestId: "r1" }, ctx);
    const r = last(ctx, "fs.stat.result");
    expect(r.stat).toBeUndefined();
    expect((r.errorDetail as Any).code).toBe("ENOENT");
    expect((r.errorDetail as Any).denied).toBeUndefined();
    expect(r.error).toMatch(/ENOENT/);
  });
});

describe("fs.readFile", () => {
  it("sends the content as binary frames and terminates with a text result", async () => {
    const ctx = makeCtx();
    await manager().handle({ type: "fs.readFile", machineId: M, path: join(root, "a.txt"), requestId: "r1" }, ctx);
    expect(ctx.frames).toHaveLength(1);
    expect(ctx.frames[0]?.header).toMatchObject({ type: FS_READ_CHUNK, requestId: "r1", seq: 0, final: true });
    expect(Buffer.from(ctx.frames[0]!.payload).toString()).toBe("hello");
    const r = last(ctx, "fs.readFile.result");
    expect(r).toMatchObject({ bytes: 5, chunks: 1 });
    expect(r.error).toBeUndefined();
  });

  it("never puts content in the text reply", async () => {
    const ctx = makeCtx();
    await manager().handle({ type: "fs.readFile", machineId: M, path: join(root, "a.txt"), requestId: "r1" }, ctx);
    expect(JSON.stringify(ctx.events)).not.toContain("hello");
    // ...and not as base64 either, which is the failure mode D1 condition 1 exists to prevent.
    expect(JSON.stringify(ctx.events)).not.toContain(Buffer.from("hello").toString("base64"));
  });

  it("chunks a payload larger than chunkBytes, numbering and terminating the frames", async () => {
    const big = Buffer.alloc(10_000, 7);
    await writeFile(join(root, "big.bin"), big);
    const fs = new FsManager({
      chunkBytes: 4096,
      authorizer: new FsAuthorizer({ roots: () => [{ id: "p1", kind: "project", path: root }], roleFor: () => "owner" }),
    });
    const ctx = makeCtx();
    await fs.handle({ type: "fs.readFile", machineId: M, path: join(root, "big.bin"), requestId: "r1" }, ctx);
    expect(ctx.frames.map((f) => f.header.seq)).toEqual([0, 1, 2]);
    expect(ctx.frames.map((f) => f.header.final)).toEqual([false, false, true]);
    expect(Buffer.concat(ctx.frames.map((f) => Buffer.from(f.payload)))).toEqual(big);
    expect(last(ctx, "fs.readFile.result")).toMatchObject({ bytes: 10_000, chunks: 3 });
  });

  it("refuses a directory with EISDIR and no frames", async () => {
    const ctx = makeCtx();
    await manager().handle({ type: "fs.readFile", machineId: M, path: root, requestId: "r1" }, ctx);
    expect(ctx.frames).toHaveLength(0);
    expect((last(ctx, "fs.readFile.result").errorDetail as Any).code).toBe("EISDIR");
  });

  it("refuses when the transport cannot carry bytes", async () => {
    const ctx = makeCtx();
    const textOnly: ReplyContext = { connectionId: ctx.connectionId, reply: ctx.reply };
    await manager().handle({ type: "fs.readFile", machineId: M, path: join(root, "a.txt"), requestId: "r1" }, textOnly);
    expect((last(ctx, "fs.readFile.result").errorDetail as Any)).toMatchObject({
      code: "ENOTSUP", denied: "no-binary-channel",
    });
  });

  it("refuses a file over maxReadBytes without reading it", async () => {
    await writeFile(join(root, "huge.bin"), Buffer.alloc(4096));
    const fs = new FsManager({
      maxReadBytes: 1024,
      authorizer: new FsAuthorizer({ roots: () => [{ id: "p1", kind: "project", path: root }], roleFor: () => "owner" }),
    });
    const ctx = makeCtx();
    await fs.handle({ type: "fs.readFile", machineId: M, path: join(root, "huge.bin"), requestId: "r1" }, ctx);
    expect(ctx.frames).toHaveLength(0);
    expect((last(ctx, "fs.readFile.result").errorDetail as Any).denied).toBe("too-large");
  });
});

describe("fs.writeFile", () => {
  const chunk = (requestId: string, text: string, extra: Partial<BinaryFrameHeaderMsg> = {}) => ({
    header: { type: FS_WRITE_CHUNK, requestId, machineId: M, seq: 0, final: true, ...extra },
    payload: new Uint8Array(Buffer.from(text)),
  });

  it("writes content that arrives after the command", async () => {
    const fs = manager();
    const ctx = makeCtx();
    const target = join(root, "written.txt");
    await fs.handle({ type: "fs.writeFile", machineId: M, path: target, requestId: "r1" }, ctx);
    expect(ctx.events).toHaveLength(0); // nothing decided until the bytes are in
    fs.handleBinary(chunk("r1", "written!"), ctx);
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(await readFile(target, "utf8")).toBe("written!");
    expect(last(ctx, "fs.writeFile.result")).toMatchObject({ bytes: 8 });
  });

  it("writes content that arrives before the command", async () => {
    const fs = manager();
    const ctx = makeCtx();
    const target = join(root, "early.txt");
    fs.handleBinary(chunk("r2", "early"), ctx);
    await fs.handle({ type: "fs.writeFile", machineId: M, path: target, requestId: "r2" }, ctx);
    expect(await readFile(target, "utf8")).toBe("early");
  });

  it("reassembles multiple chunks in seq order regardless of arrival order", async () => {
    const fs = manager();
    const ctx = makeCtx();
    const target = join(root, "multi.txt");
    fs.handleBinary(chunk("r3", "world", { seq: 1, final: true }), ctx);
    fs.handleBinary(chunk("r3", "hello ", { seq: 0, final: false }), ctx);
    await fs.handle({ type: "fs.writeFile", machineId: M, path: target, requestId: "r3" }, ctx);
    expect(await readFile(target, "utf8")).toBe("hello world");
  });

  it("waits for a gap in the chunk sequence rather than writing a hole", async () => {
    const fs = manager();
    const ctx = makeCtx();
    const target = join(root, "gap.txt");
    fs.handleBinary(chunk("r4", "tail", { seq: 2, final: true }), ctx);
    await fs.handle({ type: "fs.writeFile", machineId: M, path: target, requestId: "r4" }, ctx);
    expect(ctx.events).toHaveLength(0);
    expect(await readFile(target, "utf8").catch(() => null)).toBeNull();
  });

  it("refuses when the byte count disagrees with the command", async () => {
    const fs = manager();
    const ctx = makeCtx();
    const target = join(root, "short.txt");
    fs.handleBinary(chunk("r5", "abc"), ctx);
    await fs.handle({ type: "fs.writeFile", machineId: M, path: target, requestId: "r5", bytes: 99 }, ctx);
    expect((last(ctx, "fs.writeFile.result").errorDetail as Any).code).toBe("EINVAL");
    expect(await readFile(target, "utf8").catch(() => null)).toBeNull();
  });

  it("refuses overwrite:false on an existing file", async () => {
    const fs = manager();
    const ctx = makeCtx();
    fs.handleBinary(chunk("r6", "nope"), ctx);
    await fs.handle({ type: "fs.writeFile", machineId: M, path: join(root, "a.txt"), requestId: "r6", overwrite: false }, ctx);
    expect((last(ctx, "fs.writeFile.result").errorDetail as Any).code).toBe("EEXIST");
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("hello");
  });

  it("refuses create:false on a missing file", async () => {
    const fs = manager();
    const ctx = makeCtx();
    fs.handleBinary(chunk("r7", "nope"), ctx);
    await fs.handle({ type: "fs.writeFile", machineId: M, path: join(root, "missing.txt"), requestId: "r7", create: false }, ctx);
    expect((last(ctx, "fs.writeFile.result").errorDetail as Any).code).toBe("ENOENT");
  });

  it("drops a half-uploaded write when its connection goes away", async () => {
    const fs = manager();
    const ctx = makeCtx();
    fs.handleBinary(chunk("r8", "orphan", { final: false }), ctx);
    fs.onDisconnect(ctx.connectionId);
    await fs.handle({ type: "fs.writeFile", machineId: M, path: join(root, "orphan.txt"), requestId: "r8" }, ctx);
    expect(await readFile(join(root, "orphan.txt"), "utf8").catch(() => null)).toBeNull();
  });

  it("refuses a payload over maxWriteBytes and frees the bytes", async () => {
    const fs = new FsManager({
      maxWriteBytes: 8,
      authorizer: new FsAuthorizer({ roots: () => [{ id: "p1", kind: "project", path: root }], roleFor: () => "owner" }),
    });
    const ctx = makeCtx();
    fs.handleBinary(chunk("r9", "0123456789abcdef"), ctx);
    await fs.handle({ type: "fs.writeFile", machineId: M, path: join(root, "big.txt"), requestId: "r9" }, ctx);
    expect((last(ctx, "fs.writeFile.result").errorDetail as Any).denied).toBe("too-large");
  });

  it("does not keep buffering after a transfer has been refused", async () => {
    const fs = new FsManager({
      maxWriteBytes: 8,
      authorizer: new FsAuthorizer({ roots: () => [{ id: "p1", kind: "project", path: root }], roleFor: () => "owner" }),
    });
    const ctx = makeCtx();
    for (let seq = 0; seq < 5; seq += 1) {
      fs.handleBinary(chunk("rej", "0123456789abcdef", { seq, final: seq === 4 }), ctx);
    }
    // The doomed entry holds no payload: rejection frees the bytes and later chunks are dropped.
    const pending = (fs as unknown as { pendingWrites: Map<string, { bytes: number; chunks: Map<number, unknown> }> }).pendingWrites;
    const entry = [...pending.values()][0];
    expect(entry?.bytes).toBe(0);
    expect(entry?.chunks.size).toBe(0);
    await fs.handle({ type: "fs.writeFile", machineId: M, path: join(root, "rej.txt"), requestId: "rej" }, ctx);
    expect((last(ctx, "fs.writeFile.result").errorDetail as Any).denied).toBe("too-large");
  });

  it("ignores a chunk index above the ceiling instead of walking to it", async () => {
    const fs = manager();
    const ctx = makeCtx();
    // Without the ceiling this single frame would make the completeness check iterate two billion
    // times on the event loop, before any authorization ran.
    const started = Date.now();
    fs.handleBinary(chunk("dos", "x", { seq: 2_000_000_000, final: true }), ctx);
    await fs.handle({ type: "fs.writeFile", machineId: M, path: join(root, "dos.txt"), requestId: "dos" }, ctx);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(ctx.events).toHaveLength(0); // nothing was accepted, so nothing completes
  });

  it("caps how many transfers one connection may assemble at once", async () => {
    const fs = new FsManager({
      maxPendingWrites: 2,
      authorizer: new FsAuthorizer({ roots: () => [{ id: "p1", kind: "project", path: root }], roleFor: () => "owner" }),
    });
    const ctx = makeCtx();
    for (const id of ["a", "b", "c", "d"]) fs.handleBinary(chunk(id, "x", { final: false }), ctx);
    const pending = (fs as unknown as { pendingWrites: Map<string, unknown> }).pendingWrites;
    expect(pending.size).toBe(2);
    await fs.handle({ type: "fs.writeFile", machineId: M, path: join(root, "over.txt"), requestId: "e" }, ctx);
    expect((last(ctx, "fs.writeFile.result").errorDetail as Any).denied).toBe("too-many-requests");
  });

  it("refuses a second, contradictory final chunk rather than writing a prefix", async () => {
    const fs = manager();
    const ctx = makeCtx();
    fs.handleBinary(chunk("cf", "hello ", { seq: 0, final: false }), ctx);
    fs.handleBinary(chunk("cf", "world", { seq: 1, final: true }), ctx);
    fs.handleBinary(chunk("cf", "!", { seq: 0, final: true }), ctx);
    await fs.handle({ type: "fs.writeFile", machineId: M, path: join(root, "cf.txt"), requestId: "cf" }, ctx);
    expect((last(ctx, "fs.writeFile.result").errorDetail as Any).code).toBe("EINVAL");
    expect(await readFile(join(root, "cf.txt"), "utf8").catch(() => null)).toBeNull();
  });

  it("charges a re-sent chunk once, not twice, against the ceiling", async () => {
    const fs = new FsManager({
      maxWriteBytes: 10,
      authorizer: new FsAuthorizer({ roots: () => [{ id: "p1", kind: "project", path: root }], roleFor: () => "owner" }),
    });
    const ctx = makeCtx();
    for (let i = 0; i < 4; i += 1) fs.handleBinary(chunk("dup", "12345678", { seq: 0, final: true }), ctx);
    await fs.handle({ type: "fs.writeFile", machineId: M, path: join(root, "dup.txt"), requestId: "dup" }, ctx);
    expect(last(ctx, "fs.writeFile.result").error).toBeUndefined();
    expect(await readFile(join(root, "dup.txt"), "utf8")).toBe("12345678");
  });

  it("answers a transfer whose content never arrives, instead of going quiet", async () => {
    const fs = new FsManager({
      pendingWriteTtlMs: 10,
      authorizer: new FsAuthorizer({ roots: () => [{ id: "p1", kind: "project", path: root }], roleFor: () => "owner" }),
    });
    const ctx = makeCtx();
    fs.handleBinary(chunk("ttl", "half", { seq: 0, final: false }), ctx);
    await fs.handle({ type: "fs.writeFile", machineId: M, path: join(root, "ttl.txt"), requestId: "ttl" }, ctx);
    await new Promise((r) => setTimeout(r, 60));
    expect((last(ctx, "fs.writeFile.result").errorDetail as Any)).toMatchObject({
      code: "ETIMEDOUT", denied: "incomplete",
    });
  });

  it("ignores a bulk payload of an unrelated type", async () => {
    const fs = manager();
    const ctx = makeCtx();
    fs.handleBinary({ header: { type: "something.else", requestId: "rX" }, payload: new Uint8Array(1) }, ctx);
    await fs.handle({ type: "fs.writeFile", machineId: M, path: join(root, "x.txt"), requestId: "rX" }, ctx);
    expect(ctx.events).toHaveLength(0);
  });
});

describe("fs.mkdir / fs.delete / fs.rename", () => {
  it("creates a directory and its missing parents", async () => {
    const ctx = makeCtx();
    await manager().handle({ type: "fs.mkdir", machineId: M, path: join(root, "x", "y"), requestId: "r1" }, ctx);
    expect(last(ctx, "fs.mkdir.result").error).toBeUndefined();
    expect((await stat(join(root, "x", "y"))).isDirectory()).toBe(true);
  });

  it("fails mkdir with recursive:false on a missing parent", async () => {
    const ctx = makeCtx();
    await manager().handle({ type: "fs.mkdir", machineId: M, path: join(root, "p", "q"), requestId: "r1", recursive: false }, ctx);
    expect((last(ctx, "fs.mkdir.result").errorDetail as Any).code).toBe("ENOENT");
  });

  it("deletes a file", async () => {
    const ctx = makeCtx();
    await manager().handle({ type: "fs.delete", machineId: M, path: join(root, "a.txt"), requestId: "r1" }, ctx);
    expect(last(ctx, "fs.delete.result").error).toBeUndefined();
    expect(await readFile(join(root, "a.txt"), "utf8").catch(() => null)).toBeNull();
  });

  it("refuses to delete a non-empty directory without recursive", async () => {
    await mkdir(join(root, "full"));
    await writeFile(join(root, "full", "f"), "x");
    const ctx = makeCtx();
    await manager().handle({ type: "fs.delete", machineId: M, path: join(root, "full"), requestId: "r1" }, ctx);
    expect((last(ctx, "fs.delete.result").errorDetail as Any).code).toBe("ENOTEMPTY");
    expect((await stat(join(root, "full"))).isDirectory()).toBe(true);
  });

  it("deletes a non-empty directory with recursive", async () => {
    await mkdir(join(root, "full2"));
    await writeFile(join(root, "full2", "f"), "x");
    const ctx = makeCtx();
    await manager().handle({ type: "fs.delete", machineId: M, path: join(root, "full2"), requestId: "r1", recursive: true }, ctx);
    expect(last(ctx, "fs.delete.result").error).toBeUndefined();
    expect(await stat(join(root, "full2")).catch(() => null)).toBeNull();
  });

  it("renames within a root", async () => {
    const ctx = makeCtx();
    await manager().handle({ type: "fs.rename", machineId: M, from: join(root, "a.txt"), to: join(root, "b.txt"), requestId: "r1" }, ctx);
    expect(last(ctx, "fs.rename.result").error).toBeUndefined();
    expect(await readFile(join(root, "b.txt"), "utf8")).toBe("hello");
  });

  it("refuses a rename onto an existing target unless overwrite is set", async () => {
    await writeFile(join(root, "c.txt"), "other");
    const ctx = makeCtx();
    const cmd = { type: "fs.rename" as const, machineId: M, from: join(root, "a.txt"), to: join(root, "c.txt"), requestId: "r1" };
    await manager().handle(cmd, ctx);
    expect((last(ctx, "fs.rename.result").errorDetail as Any).code).toBe("EEXIST");
    await manager().handle({ ...cmd, requestId: "r2", overwrite: true }, ctx);
    expect(last(ctx, "fs.rename.result").error).toBeUndefined();
    expect(await readFile(join(root, "c.txt"), "utf8")).toBe("hello");
  });

  it("allows a case-only rename, which is a move and not a clash", async () => {
    const ctx = makeCtx();
    await manager().handle({ type: "fs.rename", machineId: M, from: join(root, "a.txt"), to: join(root, "A.TXT"), requestId: "r1" }, ctx);
    expect(last(ctx, "fs.rename.result").error).toBeUndefined();
  });
});

describe("authorization is enforced daemon-side", () => {
  const cases: { name: string; command: Any; type: string }[] = [
    { name: "fs.stat", type: "fs.stat.result", command: { type: "fs.stat", machineId: M, path: "", requestId: "r" } },
    { name: "fs.readFile", type: "fs.readFile.result", command: { type: "fs.readFile", machineId: M, path: "", requestId: "r" } },
    { name: "fs.mkdir", type: "fs.mkdir.result", command: { type: "fs.mkdir", machineId: M, path: "", requestId: "r" } },
    { name: "fs.delete", type: "fs.delete.result", command: { type: "fs.delete", machineId: M, path: "", requestId: "r" } },
  ];

  it("refuses every operation on a path outside every root", async () => {
    for (const c of cases) {
      const ctx = makeCtx();
      await manager().handle({ ...c.command, path: join(outside, "secret.txt") } as never, ctx);
      expect((last(ctx, c.type).errorDetail as Any), c.name).toMatchObject({
        code: "EACCES", denied: "outside-roots",
      });
      expect(ctx.frames, c.name).toHaveLength(0);
    }
  });

  it("refuses a .. escape out of a root", async () => {
    const ctx = makeCtx();
    await manager().handle({
      type: "fs.readFile", machineId: M, path: join(root, "..", "elsewhere", "secret.txt"), requestId: "r1",
    }, ctx);
    expect((last(ctx, "fs.readFile.result").errorDetail as Any).denied).toBe("outside-roots");
    expect(ctx.frames).toHaveLength(0);
  });

  it("makes a path that exists outside a grant indistinguishable from one that does not", async () => {
    const present = makeCtx();
    const absent = makeCtx();
    await manager().handle({ type: "fs.stat", machineId: M, path: join(outside, "secret.txt"), requestId: "r1" }, present);
    await manager().handle({ type: "fs.stat", machineId: M, path: join(outside, "no-such.txt"), requestId: "r1" }, absent);
    const strip = (e: Any): Any => ({ ...(e.errorDetail as Any), path: undefined });
    expect(strip(last(present, "fs.stat.result"))).toEqual(strip(last(absent, "fs.stat.result")));
    // ...and a refusal never looks like a miss.
    expect((last(present, "fs.stat.result").errorDetail as Any).code).not.toBe("ENOENT");
  });

  it("refuses a relative path without resolving it against the daemon's cwd", async () => {
    const ctx = makeCtx();
    await manager().handle({ type: "fs.stat", machineId: M, path: "sneaky/../../secret", requestId: "r1" }, ctx);
    const r = last(ctx, "fs.stat.result");
    expect((r.errorDetail as Any).code).toBe("EINVAL");
    // The reply echoes what the caller sent. Resolving first would have put the daemon's working
    // directory in it.
    expect(r.path).toBe("sneaky/../../secret");
    expect((r.errorDetail as Any).path).toBe("sneaky/../../secret");
  });

  it("refuses everything when no policy is configured at all", async () => {
    const ctx = makeCtx();
    await manager({ policy: false }).handle(
      { type: "fs.readFile", machineId: M, path: join(root, "a.txt"), requestId: "r1" }, ctx,
    );
    expect((last(ctx, "fs.readFile.result").errorDetail as Any).denied).toBe("no-policy");
  });

  it("refuses a caller with no role on this machine", async () => {
    const ctx = makeCtx("relay:m1:u-x", { userId: "u-x", name: "X" });
    await manager({ role: undefined }).handle(
      { type: "fs.stat", machineId: M, path: join(root, "a.txt"), requestId: "r1" }, ctx,
    );
    expect((last(ctx, "fs.stat.result").errorDetail as Any).denied).toBe("no-role");
  });

  describe("a viewer (observer)", () => {
    const viewer = () => manager({ role: "observer" });
    const ctxFor = () => makeCtx("relay:m1:u-v", { userId: "u-v", name: "V" });

    it("may read a file inside a root", async () => {
      const ctx = ctxFor();
      await viewer().handle({ type: "fs.readFile", machineId: M, path: join(root, "a.txt"), requestId: "r1" }, ctx);
      expect(last(ctx, "fs.readFile.result").error).toBeUndefined();
      expect(Buffer.from(ctx.frames[0]!.payload).toString()).toBe("hello");
    });

    it("may stat and list inside a root", async () => {
      const ctx = ctxFor();
      await viewer().handle({ type: "fs.stat", machineId: M, path: join(root, "a.txt"), requestId: "r1" }, ctx);
      expect(last(ctx, "fs.stat.result").error).toBeUndefined();
      await viewer().handle({ type: "fs.listDir", machineId: M, path: root, requestId: "r2" }, ctx);
      expect(last(ctx, "fs.listDir.result").error).toBeUndefined();
    });

    it("may not write, create, delete or rename", async () => {
      const fs = viewer();
      const ctx = ctxFor();
      fs.handleBinary({
        header: { type: FS_WRITE_CHUNK, requestId: "w1", machineId: M, seq: 0, final: true },
        payload: new Uint8Array(Buffer.from("nope")),
      }, ctx);
      await fs.handle({ type: "fs.writeFile", machineId: M, path: join(root, "a.txt"), requestId: "w1" }, ctx);
      await fs.handle({ type: "fs.mkdir", machineId: M, path: join(root, "new"), requestId: "w2" }, ctx);
      await fs.handle({ type: "fs.delete", machineId: M, path: join(root, "a.txt"), requestId: "w3" }, ctx);
      await fs.handle({ type: "fs.rename", machineId: M, from: join(root, "a.txt"), to: join(root, "z.txt"), requestId: "w4" }, ctx);
      for (const type of ["fs.writeFile.result", "fs.mkdir.result", "fs.delete.result", "fs.rename.result"]) {
        expect((last(ctx, type).errorDetail as Any), type).toMatchObject({ denied: "read-only-role" });
      }
      expect(await readFile(join(root, "a.txt"), "utf8")).toBe("hello");
      expect(await stat(join(root, "new")).catch(() => null)).toBeNull();
    });

    it("browses only inside its grants, and fs.roots reports them", async () => {
      const ctx = ctxFor();
      await viewer().handle({ type: "fs.listDir", machineId: M, path: outside, requestId: "r1" }, ctx);
      expect((last(ctx, "fs.listDir.result").errorDetail as Any).denied).toBe("outside-roots");
      expect(last(ctx, "fs.listDir.result").entries).toEqual([]);
      await viewer().handle({ type: "fs.roots", machineId: M, requestId: "r2" }, ctx);
      const roots = last(ctx, "fs.roots.result");
      expect(roots.scoped).toBe(true);
      expect((roots.roots as Any[]).map((r) => r.path)).toEqual([root]);
    });
  });

  it("lets the machine owner keep browsing outside the roots (the directory picker)", async () => {
    const ctx = makeCtx();
    await manager().handle({ type: "fs.listDir", machineId: M, path: outside, requestId: "r1" }, ctx);
    const r = last(ctx, "fs.listDir.result");
    expect(r.error).toBeUndefined();
    expect((r.entries as Any[]).map((e) => e.name)).toEqual(["secret.txt"]);
    await manager().handle({ type: "fs.roots", machineId: M, requestId: "r2" }, ctx);
    expect(last(ctx, "fs.roots.result").scoped).toBeUndefined();
  });

  it("covers a rename whose source is granted but whose target is not", async () => {
    const ctx = makeCtx();
    await manager().handle({
      type: "fs.rename", machineId: M, from: join(root, "a.txt"), to: join(outside, "stolen.txt"), requestId: "r1",
    }, ctx);
    expect((last(ctx, "fs.rename.result").errorDetail as Any).denied).toBe("outside-roots");
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("hello");
  });

  it("re-reads the root list per request, so a new grant works immediately", async () => {
    const grants: FsRootGrant[] = [];
    const fs = new FsManager({ authorizer: new FsAuthorizer({ roots: () => grants, roleFor: () => "owner" }) });
    const ctx = makeCtx();
    await fs.handle({ type: "fs.stat", machineId: M, path: join(root, "a.txt"), requestId: "r1" }, ctx);
    expect((last(ctx, "fs.stat.result").errorDetail as Any).denied).toBe("outside-roots");
    grants.push({ id: "p1", kind: "project", path: root });
    await fs.handle({ type: "fs.stat", machineId: M, path: join(root, "a.txt"), requestId: "r2" }, ctx);
    expect(last(ctx, "fs.stat.result").error).toBeUndefined();
  });
});

describe("fs.listDir with stat folded in", () => {
  it("returns size and mtime per entry by default", async () => {
    const ctx = makeCtx();
    await manager().handle({ type: "fs.listDir", machineId: M, path: root, requestId: "r1" }, ctx);
    const entry = (last(ctx, "fs.listDir.result").entries as Any[]).find((e) => e.name === "a.txt")!;
    expect(entry.size).toBe(5);
    expect(entry.mtime).toBeGreaterThan(0);
  });

  it("omits them when the caller opts out", async () => {
    const ctx = makeCtx();
    await manager().handle({ type: "fs.listDir", machineId: M, path: root, requestId: "r1", stat: false }, ctx);
    const entry = (last(ctx, "fs.listDir.result").entries as Any[]).find((e) => e.name === "a.txt")!;
    expect(entry.size).toBeUndefined();
    expect(entry.mtime).toBeUndefined();
  });

  it("keeps a listing alive when one entry cannot be stat'd", async () => {
    // The stats are best-effort per entry: an entry whose stat fails must cost its own size, not
    // the whole listing. A dangling link is the portable way to produce one — where the platform
    // allows creating a link at all (Windows refuses without privilege, and skips).
    const dangling = join(root, "dangling");
    try { await symlink(join(root, "gone"), dangling, "file"); } catch { return; }
    const ctx = makeCtx();
    await manager().handle({ type: "fs.listDir", machineId: M, path: root, requestId: "r1" }, ctx);
    const entries = last(ctx, "fs.listDir.result").entries as Any[];
    expect(last(ctx, "fs.listDir.result").error).toBeUndefined();
    expect(entries.find((e) => e.name === "a.txt")?.size).toBe(5);
    expect(entries.find((e) => e.name === "dangling")?.size).toBeUndefined();
  });

  it("only stats the entries it returns, so truncation bounds the cost", async () => {
    for (let i = 0; i < 6; i += 1) await writeFile(join(root, `f${i}.txt`), "xx");
    const fs = new FsManager({
      maxEntries: 3, log: () => {},
      authorizer: new FsAuthorizer({ roots: () => [{ id: "p1", kind: "project", path: root }], roleFor: () => "owner" }),
    });
    const ctx = makeCtx();
    await fs.handle({ type: "fs.listDir", machineId: M, path: root, requestId: "r1" }, ctx);
    const r = last(ctx, "fs.listDir.result");
    expect(r.truncated).toBe(true);
    expect((r.entries as Any[]).every((e) => typeof e.size === "number")).toBe(true);
    expect((r.entries as Any[]).length).toBe(3);
  });

  it("carries a structured error next to the legacy string", async () => {
    const ctx = makeCtx();
    await manager().handle({ type: "fs.listDir", machineId: M, path: join(root, "nope"), requestId: "r1" }, ctx);
    const r = last(ctx, "fs.listDir.result");
    expect(r.error).toMatch(/ENOENT/);
    expect((r.errorDetail as Any).code).toBe("ENOENT");
    expect((r.errorDetail as Any).syscall).toBeTruthy();
  });
});

describe("cancellation", () => {
  it("suppresses the reply and the frames of a cancelled read", async () => {
    const fs = manager();
    const ctx = makeCtx();
    const cancelCtx = makeCtx(ctx.connectionId);
    const pending = fs.handle({ type: "fs.readFile", machineId: M, path: join(root, "a.txt"), requestId: "r1" }, ctx);
    fs.cancel({ type: "request.cancel", requestId: "r1" }, cancelCtx);
    await pending;
    expect(ctx.events.filter((e) => e.type === "fs.readFile.result")).toHaveLength(0);
    expect(last(cancelCtx, "request.cancelled")).toMatchObject({ outcome: "cancelled" });
  });

  it("acknowledges a cancel for a write that never completed", async () => {
    const fs = manager();
    const ctx = makeCtx();
    fs.handleBinary({
      header: { type: FS_WRITE_CHUNK, requestId: "r2", machineId: M, seq: 0, final: false },
      payload: new Uint8Array(Buffer.from("half")),
    }, ctx);
    fs.cancel({ type: "request.cancel", requestId: "r2" }, ctx);
    // The transfer was registered while its bytes were still arriving, so this is a real
    // cancellation and not an "unknown" about work nobody was tracking.
    expect(last(ctx, "request.cancelled")).toMatchObject({ outcome: "cancelled" });
    await fs.handle({ type: "fs.writeFile", machineId: M, path: join(root, "cancelled.txt"), requestId: "r2" }, ctx);
    expect(await readFile(join(root, "cancelled.txt"), "utf8").catch(() => null)).toBeNull();
  });

  it("does not write when the caller disconnects between the last chunk and the write", async () => {
    const fs = manager();
    const ctx = makeCtx();
    const target = join(root, "gone.txt");
    // The command lands first, then the connection dies, then the final chunk arrives: the
    // transfer completes assembly with a cancelled registration and must not touch the disk.
    await fs.handle({ type: "fs.writeFile", machineId: M, path: target, requestId: "r3" }, ctx);
    fs.onDisconnect(ctx.connectionId);
    fs.handleBinary({
      header: { type: FS_WRITE_CHUNK, requestId: "r3", machineId: M, seq: 0, final: true },
      payload: new Uint8Array(Buffer.from("late")),
    }, ctx);
    await new Promise((r) => setTimeout(r, 20));
    expect(await readFile(target, "utf8").catch(() => null)).toBeNull();
  });
});
