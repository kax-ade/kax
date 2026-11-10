// @vitest-environment node
import { describe, expect, it } from "vitest";
import { EvidenceHistory } from "./history.js";
import { evidenceScopeKey } from "./schema.js";
import { scope, seal } from "./test-support.js";

const thumbnail = (index: number, elapsedMs = index * 500) => seal({ id: `frame-${index}`, elapsedMs, representation: "history-thumbnail", originalSha256: "a".repeat(64) });
function history(budget?: number) {
  const ring = new EvidenceHistory(budget); ring.activate("surface", "frame-a", evidenceScopeKey(scope), "run-a"); return ring;
}

describe("bounded sampled native history", () => {
  it("retains 150 frames across long pauses without wall-age eviction", async () => {
    const ring = history();
    for (let i = 0; i < 160; i++) ring.add("surface", await thumbnail(i));
    expect(ring.frames("surface")).toHaveLength(150);
    expect(ring.frames("surface")[0].receipt.elapsedMs).toBe(5000);
    ring.add("surface", await thumbnail(160, 500_000));
    expect(ring.frames("surface")).toHaveLength(150);
    expect(ring.frames("surface").at(-1)?.receipt.elapsedMs).toBe(500_000);
    expect(ring.frames("surface")[0].receipt.representation).toBe("history-thumbnail");
    expect(ring.frames("surface")[0].receipt.originalSha256).toBe("a".repeat(64));
  });

  it("preserves pinned pixels across ring eviction and refuses when pins fill the global budget", async () => {
    const first = await thumbnail(0), second = await thumbnail(1), third = await thumbnail(2);
    const size = first.receipt.image.byteLength, ring = history(size * 2);
    ring.add("surface", first); const pin = ring.pin("surface", first.receipt.id);
    ring.add("surface", second); const secondPin = ring.pin("surface", second.receipt.id);
    expect(() => ring.add("surface", third)).toThrow("Pinned");
    pin.release(); pin.release();
    ring.add("surface", third);
    expect(ring.frames("surface").map((frame) => frame.receipt.id)).toEqual(["frame-1", "frame-2"]);
    ring.clearSurface("surface");
    expect(ring.byteLength).toBe(size);
    expect(secondPin.evidence.copyBytes()).toEqual(second.copyBytes());
    secondPin.release();
    expect(ring.byteLength).toBe(0);
  });

  it("shares the budget across surfaces and clears retained pins on identity teardown", async () => {
    const first = await thumbnail(0), size = first.receipt.image.byteLength, ring = history(size);
    ring.add("surface", first); const pin = ring.pin("surface", first.receipt.id);
    ring.activate("other", "frame-a", evidenceScopeKey(scope), "run-a");
    expect(() => ring.add("other", first)).toThrow();
    const second = await thumbnail(1);
    expect(() => ring.add("other", second)).toThrow("Pinned");
    ring.clear(); pin.release();
    expect(ring.byteLength).toBe(0);
    expect(ring.frames("surface")).toEqual([]);
  });

  it("limits start rate without catch-up and rejects late or foreign runs", async () => {
    const ring = history();
    expect(ring.sampleDue("surface", "frame-a", 0)).toBe(true);
    expect(ring.sampleDue("surface", "frame-a", 65)).toBe(false);
    expect(ring.sampleDue("surface", "frame-a", 5000)).toBe(true);
    expect(ring.sampleDue("surface", "frame-a", 5000)).toBe(false);
    expect(ring.sampleDue("surface", "new-frame", 5500)).toBe(false);
    const first = await thumbnail(0); ring.add("surface", first);
    expect(() => ring.add("surface", first)).toThrow();
    const late = await seal({ id: "late", elapsedMs: 500, representation: "history-thumbnail", originalSha256: "b".repeat(64), frameGeneration: "new-frame" });
    expect(() => ring.add("surface", late)).toThrow("Late or foreign");
    const changed = await seal({ id: "changed", elapsedMs: 500, representation: "history-thumbnail", originalSha256: "b".repeat(64), source: { kind: "native-game", runId: "run-b", revision: "revision-b", entry: "index.html" } });
    expect(() => ring.add("surface", changed)).toThrow("run changed");
  });

  it("bounds bookkeeping even when tiny frames or repeated pins barely consume encoded bytes", async () => {
    const ring = history(), frame = await thumbnail(0);
    for (let i = 1; i < 32; i++) ring.activate(`surface-${i}`, "frame-a", evidenceScopeKey(scope), "run-a");
    expect(() => ring.activate("extra", "frame-a", evidenceScopeKey(scope), "run-a")).toThrow("Too many recording");
    ring.add("surface", frame);
    const pins = Array.from({ length: 128 }, () => ring.pin("surface", frame.receipt.id));
    expect(() => ring.pin("surface", frame.receipt.id)).toThrow("Too many pinned");
    pins[0].release();
    expect(() => ring.pin("surface", frame.receipt.id)).not.toThrow();
    ring.clear(); pins.forEach((pin) => pin.release());
    expect(ring.byteLength).toBe(0);
  });
  it("starts a new reel when game time regresses, clock basis changes or shape drifts", async () => {
    const ring = history();
    const clock = (timeMs: number) => ({ source: "game-reported" as const, timeMs, tick: 0, seed: 7, startId: null });
    const frame = (id: string, elapsedMs: number, timeMs?: number) => seal({ id, elapsedMs, ...(timeMs === undefined ? {} : { gameClock: clock(timeMs) }), representation: "history-thumbnail", originalSha256: "a".repeat(64) });
    ring.add("surface", await frame("a", 0, 500));
    const pin = ring.pin("surface", "a");
    ring.add("surface", await frame("b", 100, 10));
    expect(ring.frames("surface").map(frame => frame.receipt.id)).toEqual(["b"]);
    expect(pin.evidence.receipt.id).toBe("a"); pin.release();
    const changedStart = await frame("new-start", 150, 1000);
    const newStart = await seal({ ...changedStart.receipt, gameClock: { ...clock(1000), startId: "level-two" } });
    ring.add("surface", newStart);
    expect(ring.frames("surface").map(frame => frame.receipt.id)).toEqual(["new-start"]);
    ring.add("surface", await frame("c", 200));
    expect(ring.frames("surface").map(frame => frame.receipt.id)).toEqual(["c"]);
    const bytes = (await import("./test-support.js")).png();
    // The unit decoder admits a differently shaped header; browser verification uses real codecs.
    bytes[19] = 2;
    const shaped = await seal({ id: "shape", elapsedMs: 300, representation: "history-thumbnail", originalSha256: "a".repeat(64) }, bytes);
    ring.add("surface", shaped);
    expect(ring.frames("surface").map(frame => frame.receipt.id)).toEqual(["shape"]);
  });
  it("ends a clocked reel when the final comment loses its clock", async () => {
    const ring = history();
    ring.add("surface", await seal({ id: "clocked", elapsedMs: 10, gameClock: { source: "game-reported", timeMs: 123, tick: 7, seed: 1, startId: null }, representation: "history-thumbnail", originalSha256: "a".repeat(64) }));
    ring.mark("surface", (await seal({ elapsedMs: 200 })).receipt);
    expect(ring.frames("surface")).toEqual([]);
  });
  it("advances the reel boundary even when budget eviction removes its previous frame", async () => {
    const clock = (timeMs: number) => ({ source: "game-reported" as const, timeMs, tick: 7, seed: 1, startId: null });
    const a = await seal({ id: "a", elapsedMs: 10, gameClock: clock(100), representation: "history-thumbnail", originalSha256: "a".repeat(64) });
    const b = await seal({ ...a.receipt, id: "b", elapsedMs: 100, gameClock: clock(200) });
    const reset = await seal({ ...a.receipt, id: "reset", elapsedMs: 200, gameClock: clock(150) });
    const ring = history(a.receipt.image.byteLength * 2);
    ring.add("surface", a); const pin = ring.pin("surface", a.receipt.id);
    ring.add("surface", b); const reel = ring.reel("surface");
    ring.add("surface", reset);
    expect(ring.reel("surface")).not.toBe(reel);
    expect(ring.frames("surface").map(frame => frame.receipt.id)).toEqual(["reset"]);
    pin.release();
  });
});
