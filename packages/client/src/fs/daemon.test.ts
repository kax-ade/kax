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
    stat: vi.fn(async (_m: string, path: string) => {
      calls.push(`stat ${path}`);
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
    await fs.writeFile("/work/repo/a.ts", "next");
    await fs.stat("/work/repo/a.ts");
    await fs.stat("/work/repo/src");
    expect(client.calls).toEqual([
      "listDir /work/repo stat=true",
      "writeFile /work/repo/a.ts",
      "stat /work/repo/a.ts",
      "stat /work/repo/src",
    ]);

    await fs.readDir("/work/repo");
    await fs.delete("/work/repo/src", { recursive: true });
    await fs.stat("/work/repo/a.ts");
    expect(client.calls.filter((c) => c === "stat /work/repo/a.ts")).toHaveLength(2);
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
