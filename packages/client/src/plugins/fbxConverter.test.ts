import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../../../plugins/3d-previewer/fbx-converter.worker.mjs?cadre-worker-source", () => ({ default: "c2VsZi5vbm1lc3NhZ2U9KCk9Pnt9Ow==" }));
import { convertFbx, type FbxSnapshot } from "../../../../plugins/3d-previewer/fbx-converter";

const snapshot: FbxSnapshot = { gameId: "game", path: "assets/person.fbx", sourceVersion: "a".repeat(64), size: 64, resources: [] };

describe("isolated FBX worker URL ownership", () => {
  const live = new Map<string, Blob>();
  const workers: WorkerDouble[] = [];
  let constructorFails = false, postFails = false;
  const revoke = vi.fn((url: string) => live.delete(url));
  const create = vi.fn((blob: Blob) => { const url = `blob:worker-${live.size}`; live.set(url, blob); return url; });
  class WorkerDouble {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    onmessageerror: (() => void) | null = null;
    started = false;
    terminate = vi.fn();
    postMessage = vi.fn((_message: unknown, _transfer: unknown) => { if (postFails) throw new Error("transfer failed"); });
    constructor(readonly url: string, readonly options: WorkerOptions) {
      if (constructorFails) throw new Error("worker refused");
      workers.push(this);
      // Model WebKit's deferred script fetch, rather than synchronously consuming the URL.
      queueMicrotask(() => { if (live.has(url)) this.started = true; else this.onerror?.(); });
    }
  }
  const run = (signal = new AbortController().signal) => convertFbx(snapshot, new ArrayBuffer(64), signal);
  const released = () => { expect(workers[0]!.terminate).toHaveBeenCalledTimes(1); expect(revoke).toHaveBeenCalledTimes(1); expect(live.size).toBe(0); expect(vi.getTimerCount()).toBe(0); };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    workers.length = 0; live.clear(); constructorFails = postFails = false;
    create.mockClear(); revoke.mockClear();
    vi.stubGlobal("Worker", WorkerDouble);
    vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: revoke });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("retains the classic script URL through deferred startup and releases only after successful conversion", async () => {
    const controller = new AbortController(), result = run(controller.signal);
    expect(create.mock.calls[0]![0].type).toBe("text/javascript;charset=utf-8");
    expect(workers[0]!.options).toEqual({ type: "classic" });
    expect(revoke).not.toHaveBeenCalled();
    await Promise.resolve(); expect(workers[0]!.started).toBe(true);
    workers[0]!.onmessage!({ data: { ok: true, bytes: new ArrayBuffer(24) } });
    expect((await result).byteLength).toBe(24); released();
    controller.abort(); workers[0]!.onerror!();
    expect(revoke).toHaveBeenCalledTimes(1);
  });
  it("keeps source and exact sibling snapshots on the existing transferable path", async () => {
    const sidecar = { ...snapshot, resources: [{ path: "assets/checker.png", version: "b".repeat(64), offset: 64, size: 3 }] };
    const input = new Uint8Array(67); input.set([1, 2, 3], 64);
    const result = convertFbx(sidecar, input.buffer, new AbortController().signal);
    const [message, transfer] = workers[0]!.postMessage.mock.calls[0]! as [{ source: ArrayBuffer; resources: { name: string; bytes: ArrayBuffer }[] }, ArrayBuffer[]];
    expect(message.source.byteLength).toBe(64);
    expect(message.resources[0]!.name).toBe("checker.png");
    expect([...new Uint8Array(message.resources[0]!.bytes)]).toEqual([1, 2, 3]);
    expect(transfer).toEqual([message.source, message.resources[0]!.bytes]);
    workers[0]!.onmessage!({ data: { ok: true, bytes: new ArrayBuffer(24) } });
    await result; released();
  });
  it.each([null, {}, { ok: false, error: "unsupported model" }, { ok: true, bytes: new ArrayBuffer(1) }])("releases a failed or malformed worker reply: %j", async reply => {
    const result = run();
    workers[0]!.onmessage!({ data: reply });
    await expect(result).rejects.toThrow(); released();
  });
  it.each(["onerror", "onmessageerror"] as const)("releases on %s", async event => {
    const result = run(); workers[0]![event]!();
    await expect(result).rejects.toThrow(/isolated FBX/i); released();
  });
  it("starts no worker or URL for an already aborted operation", async () => {
    const controller = new AbortController(); controller.abort();
    await expect(run(controller.signal)).rejects.toThrow(/cancelled/);
    expect(create).not.toHaveBeenCalled(); expect(workers).toHaveLength(0); expect(vi.getTimerCount()).toBe(0);
  });
  it("releases on abort and ignores late success/error callbacks", async () => {
    const controller = new AbortController(), result = run(controller.signal);
    controller.abort(); await expect(result).rejects.toThrow(/cancelled/); released();
    workers[0]!.onmessage!({ data: { ok: true, bytes: new ArrayBuffer(24) } }); workers[0]!.onerror!();
    expect(revoke).toHaveBeenCalledTimes(1);
  });
  it("retains the URL until the existing ten-second deadline, then terminates and revokes", async () => {
    const result = run();
    vi.advanceTimersByTime(9999); expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); await expect(result).rejects.toThrow(/10 second deadline/); released();
  });
  it("revokes after a constructor failure without a worker or fallback", async () => {
    constructorFails = true;
    await expect(run()).rejects.toThrow(/could not start/);
    expect(workers).toHaveLength(0); expect(revoke).toHaveBeenCalledTimes(1); expect(live.size).toBe(0); expect(vi.getTimerCount()).toBe(0);
  });
  it("releases after a transfer failure", async () => {
    postFails = true;
    await expect(run()).rejects.toThrow(/receive its snapshot/); released();
  });
  it("clears its deadline when URL creation is refused", async () => {
    create.mockImplementationOnce(() => { throw new Error("Blob URLs unavailable"); });
    await expect(run()).rejects.toThrow(/could not start/);
    expect(workers).toHaveLength(0); expect(revoke).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });
});
