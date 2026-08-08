import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEventMsg } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { FsManager } from "./fs/fs-manager.js";
import { RequestRegistry } from "./requests.js";

function ctxFor(connectionId: string): ReplyContext & { replies: DaemonEventMsg[] } {
  const replies: DaemonEventMsg[] = [];
  return { connectionId, replies, reply: (event) => replies.push(event) };
}

describe("RequestRegistry", () => {
  it("acknowledges a cancel for work that is in flight", () => {
    const registry = new RequestRegistry();
    const ctx = ctxFor("c-1");
    registry.begin("r-1", ctx);
    expect(registry.isActive("c-1", "r-1")).toBe(true);

    registry.cancel({ type: "request.cancel", requestId: "r-1" }, ctx);

    expect(ctx.replies).toEqual([{ type: "request.cancelled", requestId: "r-1", outcome: "cancelled" }]);
    expect(registry.isActive("c-1", "r-1")).toBe(false);
    expect(registry.size).toBe(0);
  });

  it("still acknowledges a cancel that raced its own result, so no caller waits forever", () => {
    const registry = new RequestRegistry();
    const ctx = ctxFor("c-1");
    registry.begin("r-1", ctx).finish();

    registry.cancel({ type: "request.cancel", requestId: "r-1", machineId: "m-1", reason: "collapsed" }, ctx);

    expect(ctx.replies).toEqual([{
      type: "request.cancelled", requestId: "r-1", machineId: "m-1", outcome: "unknown", reason: "collapsed",
    }]);
  });

  it("aborts the signal so signal-aware work can stop for real", () => {
    const registry = new RequestRegistry();
    const ctx = ctxFor("c-1");
    const handle = registry.begin("r-1", ctx);
    expect(handle.signal.aborted).toBe(false);
    expect(handle.cancelled).toBe(false);

    registry.cancel({ type: "request.cancel", requestId: "r-1" }, ctx);

    expect(handle.signal.aborted).toBe(true);
    expect(handle.cancelled).toBe(true);
  });

  it("lets a reused requestId supersede the older one", () => {
    const registry = new RequestRegistry();
    const ctx = ctxFor("c-1");
    const first = registry.begin("r-1", ctx);
    const second = registry.begin("r-1", ctx);

    expect(first.cancelled).toBe(true);
    expect(second.cancelled).toBe(false);
    expect(registry.size).toBe(1);
    // The superseded handle must not evict the live entry when it finishes.
    first.finish();
    expect(registry.isActive("c-1", "r-1")).toBe(true);
  });

  it("cancels everything a closing connection was waiting for, and nothing else", () => {
    const registry = new RequestRegistry();
    const mine = ctxFor("c-1");
    const theirs = ctxFor("c-2");
    const a = registry.begin("r-1", mine);
    const b = registry.begin("r-2", mine);
    const c = registry.begin("r-3", theirs);

    registry.cancelConnection("c-1");

    expect([a.cancelled, b.cancelled, c.cancelled]).toEqual([true, true, false]);
    expect(registry.size).toBe(1);
    // A disconnect is not a request: nobody is left to receive an acknowledgement.
    expect(mine.replies).toHaveLength(0);
  });


  it("scopes a requestId to its connection, so two clients cannot collide", () => {
    const registry = new RequestRegistry();
    const mine = ctxFor("c-1");
    const theirs = ctxFor("c-2");
    // requestIds are client-minted; nothing stops two clients choosing the same one.
    const a = registry.begin("r-1", mine);
    const b = registry.begin("r-1", theirs);

    expect(a.cancelled).toBe(false); // the second client did not supersede the first
    expect(b.cancelled).toBe(false);
    expect(registry.size).toBe(2);

    // ...and a cancel only reaches the sender's own request.
    registry.cancel({ type: "request.cancel", requestId: "r-1" }, theirs);
    expect(a.cancelled).toBe(false);
    expect(b.cancelled).toBe(true);
    expect(theirs.replies).toEqual([{ type: "request.cancelled", requestId: "r-1", outcome: "cancelled" }]);
    expect(mine.replies).toHaveLength(0);
  });

  it("answers `unknown` when a caller cancels an id only another caller has in flight", () => {
    const registry = new RequestRegistry();
    const mine = ctxFor("c-1");
    const theirs = ctxFor("c-2");
    const a = registry.begin("r-1", mine);

    registry.cancel({ type: "request.cancel", requestId: "r-1" }, theirs);

    expect(a.cancelled).toBe(false);
    expect(theirs.replies).toEqual([{ type: "request.cancelled", requestId: "r-1", outcome: "unknown" }]);
  });

  it("leaks nothing when a request finishes normally", () => {
    const registry = new RequestRegistry();
    const ctx = ctxFor("c-1");
    for (let i = 0; i < 100; i += 1) registry.begin(`r-${i}`, ctx).finish();
    expect(registry.size).toBe(0);
  });
});

describe("FsManager cancellation", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "cadre-cancel-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("registers a listDir while it runs and releases it afterwards", async () => {
    const fs = new FsManager();
    await mkdir(join(root, "a"));
    const ctx = ctxFor("c-1");
    const pending = fs.handle({ type: "fs.listDir", machineId: "m-1", path: root, requestId: "r-1" }, ctx);
    expect(fs.requests.isActive("c-1", "r-1")).toBe(true);
    await pending;
    expect(fs.requests.isActive("c-1", "r-1")).toBe(false);
    expect(ctx.replies.map((r) => r.type)).toEqual(["fs.listDir.result"]);
  });

  it("suppresses the result of a cancelled listDir", async () => {
    const fs = new FsManager();
    await mkdir(join(root, "a"));
    const ctx = ctxFor("c-1");
    const pending = fs.handle({ type: "fs.listDir", machineId: "m-1", path: root, requestId: "r-1" }, ctx);
    fs.cancel({ type: "request.cancel", requestId: "r-1" }, ctx);
    await pending;

    // The acknowledgement arrives; the result the caller stopped waiting for does not.
    expect(ctx.replies.map((r) => r.type)).toEqual(["request.cancelled"]);
  });

  it("suppresses the result of a cancelled roots probe", async () => {
    const fs = new FsManager({ homedir: () => "/home/u", platform: "linux" });
    const ctx = ctxFor("c-1");
    const pending = fs.handle({ type: "fs.roots", machineId: "m-1", requestId: "r-2" }, ctx);
    fs.cancel({ type: "request.cancel", requestId: "r-2" }, ctx);
    await pending;
    expect(ctx.replies.map((r) => r.type)).toEqual(["request.cancelled"]);
  });

  it("cancels a request when its connection goes away, with no reply at all", async () => {
    const fs = new FsManager();
    const ctx = ctxFor("c-1");
    const pending = fs.handle({ type: "fs.listDir", machineId: "m-1", path: root, requestId: "r-1" }, ctx);
    fs.onDisconnect("c-1");
    await pending;
    expect(ctx.replies).toHaveLength(0);
  });

  it("leaves a different connection's request alone", async () => {
    const fs = new FsManager();
    const mine = ctxFor("c-1");
    const pending = fs.handle({ type: "fs.listDir", machineId: "m-1", path: root, requestId: "r-1" }, mine);
    fs.onDisconnect("c-2");
    await pending;
    expect(mine.replies.map((r) => r.type)).toEqual(["fs.listDir.result"]);
  });

  it("cancelling an unknown request is acknowledged rather than ignored", () => {
    const fs = new FsManager();
    const ctx = ctxFor("c-1");
    fs.cancel({ type: "request.cancel", requestId: "never-started" }, ctx);
    expect(ctx.replies).toEqual([{ type: "request.cancelled", requestId: "never-started", outcome: "unknown" }]);
  });
});
