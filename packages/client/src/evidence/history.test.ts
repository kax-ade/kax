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
  it("keeps at most 24 captured thumbnails spanning 12 seconds, with honest gaps", async () => {
    const ring = history();
    for (let i = 0; i < 50; i++) ring.add("surface", await thumbnail(i));
    expect(ring.frames("surface")).toHaveLength(24);
    expect(ring.frames("surface")[0].receipt.elapsedMs).toBe(13_000);
    ring.add("surface", await thumbnail(50, 50_000));
    expect(ring.frames("surface").map((frame) => frame.receipt.elapsedMs)).toEqual([50_000]);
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

  it("samples at most twice per second, without catch-up and without accepting late or foreign runs", async () => {
    const ring = history();
    expect(ring.sampleDue("surface", "frame-a", 0)).toBe(true);
    expect(ring.sampleDue("surface", "frame-a", 499)).toBe(false);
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
});
