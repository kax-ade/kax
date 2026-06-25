import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { FsManager } from "./fs-manager.js";

let root: string;
const replies: any[] = [];
const ctx = { connectionId: "c1", reply: (e: any) => replies.push(e) };

beforeEach(async () => {
  replies.length = 0;
  root = await mkdtemp(join(tmpdir(), "cadre-fs-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("FsManager.handle fs.listDir", () => {
  it("lists directory entries, dirs first, alphabetical, with absolute paths", async () => {
    await mkdir(join(root, "b-dir"));
    await mkdir(join(root, "a-dir"));
    await writeFile(join(root, "c.txt"), "x");
    await writeFile(join(root, "b.txt"), "x");
    const fs = new FsManager({});
    await fs.handle({ type: "fs.listDir", machineId: "m1", path: root, requestId: "r1" }, ctx);
    const r = replies.find((x) => x.type === "fs.listDir.result");
    expect(r.machineId).toBe("m1");
    expect(r.path).toBe(root);
    expect(r.parent).toBeTruthy();
    expect(r.entries.map((e: any) => e.name)).toEqual(["a-dir", "b-dir", "b.txt", "c.txt"]);
    for (const e of r.entries) expect(e.path.startsWith(root)).toBe(true);
    expect(r.entries[0].isDir).toBe(true);
    expect(r.entries[2].isDir).toBe(false);
    expect(r.error).toBeUndefined();
  });

  it("returns parent=null when listing a filesystem root (POSIX) or drive letter (Windows)", async () => {
    const fs = new FsManager({});
    const at = sep === "\\" ? "C:\\" : "/";
    await fs.handle({ type: "fs.listDir", machineId: "m1", path: at, requestId: "r1" }, ctx);
    const r = replies.find((x) => x.type === "fs.listDir.result");
    expect(r.parent).toBeNull();
  });

  it("returns error for missing path (ENOENT)", async () => {
    const fs = new FsManager({});
    await fs.handle({ type: "fs.listDir", machineId: "m1", path: join(root, "nope"), requestId: "r1" }, ctx);
    const r = replies.find((x) => x.type === "fs.listDir.result");
    expect(r.error).toMatch(/ENOENT/);
    expect(r.entries).toEqual([]);
  });

  it("returns error for a file (ENOTDIR)", async () => {
    const f = join(root, "f");
    await writeFile(f, "x");
    const fs = new FsManager({});
    await fs.handle({ type: "fs.listDir", machineId: "m1", path: f, requestId: "r1" }, ctx);
    const r = replies.find((x) => x.type === "fs.listDir.result");
    expect(r.error).toMatch(/ENOTDIR/);
  });

  it("resolves symlinks to directories as dirs", async () => {
    const target = join(root, "target");
    await mkdir(target);
    const link = join(root, "link");
    try { await symlink(target, link, "dir"); } catch { return; } // skip on Win without admin
    const fs = new FsManager({});
    await fs.handle({ type: "fs.listDir", machineId: "m1", path: root, requestId: "r1" }, ctx);
    const r = replies.find((x) => x.type === "fs.listDir.result");
    const link2 = r.entries.find((e: any) => e.name === "link");
    expect(link2.isDir).toBe(true);
  });

  it("truncates very large directories with truncated=true", async () => {
    const fs = new FsManager({ maxEntries: 3, log: () => {} });
    await mkdir(join(root, "a"));
    await mkdir(join(root, "b"));
    await mkdir(join(root, "c"));
    await mkdir(join(root, "d"));
    await fs.handle({ type: "fs.listDir", machineId: "m1", path: root, requestId: "r1" }, ctx);
    const r = replies.find((x) => x.type === "fs.listDir.result");
    expect(r.truncated).toBe(true);
    expect(r.entries.length).toBe(3);
  });
});

describe("FsManager.handle fs.roots", () => {
  it("returns home + at least one root + separator", async () => {
    const fs = new FsManager({ homedir: () => "/home/u", driveProbe: async () => true, platform: "linux" });
    await fs.handle({ type: "fs.roots", machineId: "m1", requestId: "r1" }, ctx);
    const r = replies.find((x) => x.type === "fs.roots.result");
    expect(r.home).toBe("/home/u");
    expect(r.separator).toBe("/");
    expect(r.roots).toEqual([{ name: "/", path: "/" }]);
  });

  it("probes Windows drive letters when platform=win32", async () => {
    const present = new Set(["C:\\", "D:\\"]);
    const fs = new FsManager({
      homedir: () => "C\\Users\\u",
      driveProbe: async (p) => present.has(p),
      platform: "win32",
    });
    await fs.handle({ type: "fs.roots", machineId: "m1", requestId: "r1" }, ctx);
    const r = replies.find((x) => x.type === "fs.roots.result");
    expect(r.separator).toBe("\\");
    expect(r.roots.map((x: any) => x.path)).toEqual(["C:\\", "D:\\"]);
  });
});
