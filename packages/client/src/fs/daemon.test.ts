import { describe, it, expect, vi } from "vitest";
import { createDaemonFileSystem } from "./daemon.js";
import type { DaemonFsClient } from "./daemonClient.js";
import { FsRequestError } from "./types.js";

/** A recording stand-in for the correlator: the seam's contract is what it asks for. */
function fakeClient(overrides: Partial<DaemonFsClient> = {}) {
  const calls: string[] = [];
  const client = {
    calls,
    listDir: vi.fn(async (_m: string, path: string, opts?: { stat?: boolean }) => {
      calls.push(`listDir ${path} stat=${String(opts?.stat)}`);
      return {
        type: "fs.listDir.result" as const,
        requestId: "r", machineId: "m-1", path, parent: null,
        entries: [
          { name: "a.ts", path: `${path}/a.ts`, isDir: false, size: 10, mtime: 1000 },
          { name: "src", path: `${path}/src`, isDir: true, size: 0, mtime: 900 },
          { name: "gone.ts", path: `${path}/gone.ts`, isDir: false }, // per-entry stat failed
        ],
      };
    }),
    /**
     * A stat that **agrees with the listing** for the paths the listing covered. A real daemon
     * answers both from the same file, so a fake whose two answers disagree would make every write
     * look like an external edit (see the conflict check in `daemon.ts`).
     */
    stat: vi.fn(async (_m: string, path: string) => {
      calls.push(`stat ${path}`);
      if (path === "/work/repo/a.ts") return { size: 10, isDir: false, mtime: 1000, ctime: 4 };
      if (path === "/work/repo/src") return { size: 0, isDir: true, mtime: 900, ctime: 4 };
      return { size: 99, isDir: false, mtime: 5, ctime: 4 };
    }),
    readFile: vi.fn(async (_m: string, path: string) => {
      calls.push(`readFile ${path}`);
      return { bytes: new TextEncoder().encode("hello"), mtime: 7 };
    }),
    writeFile: vi.fn(async (_m: string, path: string) => {
      calls.push(`writeFile ${path}`);
    }),
    mkdir: vi.fn(async (_m: string, path: string) => {
      calls.push(`mkdir ${path}`);
    }),
    delete: vi.fn(async (_m: string, path: string) => {
      calls.push(`delete ${path}`);
    }),
    rename: vi.fn(async (_m: string, from: string, to: string) => {
      calls.push(`rename ${from} -> ${to}`);
    }),
    ...overrides,
  };
  return client as unknown as DaemonFsClient & { calls: string[] };
}

describe("the daemon filesystem seam", () => {
  it("asks for the stat with the listing, and then answers stat() without a round trip", async () => {
    const client = fakeClient();
    const fs = createDaemonFileSystem(client, "m-1");

    const entries = await fs.readDir("/work/repo");
    expect(client.calls).toEqual(["listDir /work/repo stat=true"]);
    expect(entries[0]).toMatchObject({ name: "a.ts", size: 10, mtime: 1000 });

    await expect(fs.stat("/work/repo/a.ts")).resolves.toEqual({ size: 10, isDir: false, mtime: 1000 });
    await expect(fs.stat("/work/repo/src")).resolves.toEqual({ size: 0, isDir: true, mtime: 900 });
    // Still exactly one round trip: this is the N+1 the listing exists to avoid.
    expect(client.calls).toEqual(["listDir /work/repo stat=true"]);
  });

  it("does not invent a stat the daemon could not take", async () => {
    const client = fakeClient();
    const fs = createDaemonFileSystem(client, "m-1");
    await fs.readDir("/work/repo");
    await fs.stat("/work/repo/gone.ts");
    expect(client.calls).toContain("stat /work/repo/gone.ts");
  });

  it("expires a listing-derived stat rather than answering from a stale one forever", async () => {
    let now = 1_000;
    const client = fakeClient();
    const fs = createDaemonFileSystem(client, "m-1", { statTtlMs: 100, now: () => now });
    await fs.readDir("/work/repo");
    await fs.stat("/work/repo/a.ts");
    expect(client.calls).toHaveLength(1);
    now += 101;
    await fs.stat("/work/repo/a.ts");
    expect(client.calls).toEqual(["listDir /work/repo stat=true", "stat /work/repo/a.ts"]);
  });

  it("a mutation invalidates every cached stat, not only the path it touched", async () => {
    const client = fakeClient();
    const fs = createDaemonFileSystem(client, "m-1");
    await fs.readDir("/work/repo");

    // The write is to one file; the sibling, the parent and a differently-cased spelling all have
    // to be re-asked, because a targeted drop would have kept a stale answer for each of them.
    // The `stat` before the write is the conflict check: the cache spoke for this path, so the
    // write verifies that what it is overwriting is still what was described.
    await fs.writeFile("/work/repo/a.ts", "next");
    await fs.stat("/work/repo/a.ts");
    await fs.stat("/work/repo/src");
    expect(client.calls).toEqual([
      "listDir /work/repo stat=true",
      "stat /work/repo/a.ts",
      "writeFile /work/repo/a.ts",
      "stat /work/repo/a.ts",
      "stat /work/repo/src",
    ]);

    await fs.readDir("/work/repo");
    await fs.delete("/work/repo/src", { recursive: true });
    await fs.stat("/work/repo/a.ts");
    // Three: the write's conflict check, the stat after the write, and this one after the delete.
    expect(client.calls.filter((c) => c === "stat /work/repo/a.ts")).toHaveLength(3);
  });

  it("refreshes the cached stat of a file it just read, so the etag is the read's own", async () => {
    const client = fakeClient();
    const fs = createDaemonFileSystem(client, "m-1");
    await expect(fs.readFile("/work/repo/a.ts")).resolves.toBe("hello");
    await expect(fs.stat("/work/repo/a.ts")).resolves.toEqual({ size: 5, isDir: false, mtime: 7 });
    expect(client.calls).toEqual(["readFile /work/repo/a.ts"]);
  });

  it("keeps the ctime an earlier stat supplied, which a read cannot know", async () => {
    const client = fakeClient();
    const fs = createDaemonFileSystem(client, "m-1");
    await fs.stat("/work/repo/a.ts");                       // size 99, mtime 5, ctime 4
    await expect(fs.readFile("/work/repo/a.ts")).resolves.toBe("hello");
    await expect(fs.stat("/work/repo/a.ts")).resolves.toEqual({ size: 5, isDir: false, mtime: 7, ctime: 4 });
  });

  it("refuses a file that is not UTF-8 instead of handing back mojibake", async () => {
    const client = fakeClient({
      readFile: vi.fn(async () => ({ bytes: Uint8Array.from([0xff, 0xfe, 0x00]) })),
    } as Partial<DaemonFsClient>);
    const fs = createDaemonFileSystem(client, "m-1");
    await expect(fs.readFile("/work/repo/logo.png")).rejects.toThrow(/not valid UTF-8/);
  });

  /**
   * The same bytes, undecoded. `readFile`'s `EILSEQ` above is a deliberate refusal for text that
   * will be edited and written back; a markdown preview drawing a PNG needs the other answer, and
   * the wire already carried it.
   */
  it("serves the bytes of a file the text read refuses", async () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]);
    const client = fakeClient({
      readFile: vi.fn(async () => ({ bytes: png, mtime: 11 })),
    } as Partial<DaemonFsClient>);
    const fs = createDaemonFileSystem(client, "m-1");
    await expect(fs.readFileBytes("/work/repo/logo.png")).resolves.toEqual(png);
    // And it refreshes the same stat a text read would, so the two paths cannot disagree about
    // how big the file is.
    await expect(fs.stat("/work/repo/logo.png")).resolves.toEqual({ size: 7, isDir: false, mtime: 11 });
  });

  it("passes a refusal straight through, so denied cannot be mistaken for missing", async () => {
    const denial = new FsRequestError("path is outside every granted root", {
      code: "EACCES", denied: "outside-roots", path: "/etc",
    });
    const client = fakeClient({ listDir: vi.fn(async () => { throw denial; }) } as Partial<DaemonFsClient>);
    const fs = createDaemonFileSystem(client, "m-1");
    await expect(fs.readDir("/etc")).rejects.toBe(denial);
  });

  it("forwards a cancellation signal to the request it belongs to", async () => {
    const client = fakeClient();
    const fs = createDaemonFileSystem(client, "m-1");
    const signal = new AbortController().signal;
    await fs.readDir("/work/repo", { signal });
    expect(client.listDir).toHaveBeenCalledWith("m-1", "/work/repo", { signal, stat: true });
  });

  it("refuses to overwrite a file that changed under a stat this cache answered", async () => {
    // The hole this closes: VS Code's etag is `mtime + size` and it re-stats before writing, so a
    // cached stat inside the TTL makes an external edit invisible and the save clobbers it.
    let mtime = 1000;
    const client = fakeClient({
      stat: vi.fn(async (_m: string, path: string) => {
        (client as unknown as { calls: string[] }).calls.push(`stat ${path}`);
        return { size: 10, isDir: false, mtime, ctime: 4 };
      }),
    } as Partial<DaemonFsClient>);
    const fs = createDaemonFileSystem(client, "m-1");

    await fs.readDir("/work/repo"); // a.ts: size 10, mtime 1000, now cached
    mtime = 2000;                   // and then somebody else edits it

    await expect(fs.writeFile("/work/repo/a.ts", "mine")).rejects.toThrow(/changed on disk/);
    expect(client.writeFile).not.toHaveBeenCalled();
    // The refusal still invalidates: the next read must not be answered from the stale entry.
    await fs.stat("/work/repo/a.ts");
    expect(client.calls.filter((c) => c === "stat /work/repo/a.ts")).toHaveLength(2);
  });

  it("lets an unchanged file through, at the cost of one stat", async () => {
    const client = fakeClient();
    const fs = createDaemonFileSystem(client, "m-1");
    await fs.readDir("/work/repo");
    await expect(fs.writeFile("/work/repo/a.ts", "next")).resolves.toBeUndefined();
    expect(client.writeFile).toHaveBeenCalledWith("m-1", "/work/repo/a.ts", expect.anything());
  });

  it("does not stat a path the cache never spoke for", async () => {
    const client = fakeClient();
    const fs = createDaemonFileSystem(client, "m-1");
    await fs.writeFile("/work/repo/brand-new.ts", "hello");
    expect(client.calls).toEqual(["writeFile /work/repo/brand-new.ts"]);
  });

  it("does not let a listing that started before a mutation refill the cache after it", async () => {
    // The race: `finally { forget() }` clears what exists *now*; a request already in flight lands
    // afterwards carrying pre-mutation metadata, and storing it makes the invalidation a no-op.
    let release: (() => void) | undefined;
    const client = fakeClient({
      listDir: vi.fn(async (_m: string, path: string) => {
        await new Promise<void>((resolve) => { release = resolve; });
        return {
          type: "fs.listDir.result" as const,
          requestId: "r", machineId: "m-1", path, parent: null,
          entries: [{ name: "a.ts", path: `${path}/a.ts`, isDir: false, size: 10, mtime: 1000 }],
        };
      }),
    } as Partial<DaemonFsClient>);
    const fs = createDaemonFileSystem(client, "m-1");

    const listing = fs.readDir("/work/repo");
    await fs.delete("/work/repo/a.ts", { recursive: false }); // lands first, and empties the cache
    release?.();
    await listing;

    // The listing still answers *its own* caller; it just does not write down what it saw.
    await fs.stat("/work/repo/a.ts");
    expect(client.stat).toHaveBeenCalledTimes(1);
  });

  it("empties the cache when the daemon refuses, so metadata cannot outlive the access", async () => {
    const denial = new FsRequestError("path is not inside any root granted to this caller", {
      code: "EACCES", denied: "outside-roots", path: "/work/repo",
    });
    let allowed = true;
    const client = fakeClient({
      listDir: vi.fn(async (_m: string, path: string) => {
        if (!allowed) throw denial;
        return {
          type: "fs.listDir.result" as const,
          requestId: "r", machineId: "m-1", path, parent: null,
          entries: [{ name: "a.ts", path: `${path}/a.ts`, isDir: false, size: 10, mtime: 1000 }],
        };
      }),
    } as Partial<DaemonFsClient>);
    const fs = createDaemonFileSystem(client, "m-1");

    await fs.readDir("/work/repo");
    allowed = false; // the share is revoked
    await expect(fs.readDir("/work/repo")).rejects.toBe(denial);

    // A cache hit makes no request, so nothing else would ever notice the revocation.
    await fs.stat("/work/repo/a.ts");
    expect(client.stat).toHaveBeenCalledTimes(1);
  });

  it("bounds the cache, rather than growing one entry per file browsed", async () => {
    const client = fakeClient({
      listDir: vi.fn(async (_m: string, path: string) => ({
        type: "fs.listDir.result" as const,
        requestId: "r", machineId: "m-1", path, parent: null,
        entries: Array.from({ length: 1500 }, (_, i) => ({
          name: `f${i}.ts`, path: `${path}/f${i}.ts`, isDir: false, size: 1, mtime: 1,
        })),
      })),
    } as Partial<DaemonFsClient>);
    const fs = createDaemonFileSystem(client, "m-1");

    await fs.readDir("/work/a");
    await fs.readDir("/work/b"); // 3000 entries seen, and the TTL has expired for none of them
    // The newest listing is intact...
    await fs.stat("/work/b/f1499.ts");
    expect(client.stat).not.toHaveBeenCalled();
    // ...and the oldest was evicted rather than kept for the page's lifetime.
    await fs.stat("/work/a/f0.ts");
    expect(client.stat).toHaveBeenCalledTimes(1);
  });

  it("mutations are addressed to this machine with the options the seam promises", async () => {
    const client = fakeClient();
    const fs = createDaemonFileSystem(client, "m-1");
    await fs.mkdir("/work/repo/new");
    await fs.delete("/work/repo/old", { recursive: false });
    await fs.rename("/work/repo/a.ts", "/work/repo/b.ts", { overwrite: true });
    expect(client.mkdir).toHaveBeenCalledWith("m-1", "/work/repo/new", { recursive: true });
    expect(client.delete).toHaveBeenCalledWith("m-1", "/work/repo/old", { recursive: false });
    expect(client.rename).toHaveBeenCalledWith("m-1", "/work/repo/a.ts", "/work/repo/b.ts", { overwrite: true });
  });
});
