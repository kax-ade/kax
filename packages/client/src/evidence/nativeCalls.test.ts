// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { EvidenceNativeCalls } from "./nativeCalls.js";
import { deferred } from "./test-support.js";

describe("native evidence call arbitration", () => {
  it("skips sampling while busy and gives the single waiting user control the next slot", async () => {
    const calls = new EvidenceNativeCalls(), snapshot = deferred<string>(), order: string[] = [];
    const sampling = calls.sample(async () => { order.push("sample"); return snapshot.promise; });
    const input = calls.user(async () => { order.push("input"); return "input done"; });
    await expect(calls.user(async () => "extra")).rejects.toMatchObject({ code: "busy" });
    const skipped = vi.fn(async () => "unexpected sample");
    await expect(calls.sample(skipped)).resolves.toBeUndefined();
    expect(skipped).not.toHaveBeenCalled();
    snapshot.resolve("snapshot done");
    await expect(sampling).resolves.toBe("snapshot done");
    await expect(input).resolves.toBe("input done");
    expect(order).toEqual(["sample", "input"]);
  });

  it("invalidates active and queued results immediately, without starting a queued call", async () => {
    const calls = new EvidenceNativeCalls(), snapshot = deferred<string>();
    let nativeSignal: AbortSignal | undefined;
    const sampling = calls.sample(async (signal) => { nativeSignal = signal; return snapshot.promise; });
    const control = vi.fn(async () => "input");
    const waiting = calls.user(control);
    const samplingFailure = expect(sampling).rejects.toMatchObject({ code: "revoked" });
    const waitingFailure = expect(waiting).rejects.toMatchObject({ code: "revoked" });
    await Promise.resolve();
    calls.invalidate();
    await samplingFailure; await waitingFailure;
    expect(nativeSignal?.aborted).toBe(true);
    snapshot.resolve("late pixels");
    await Promise.resolve(); await Promise.resolve();
    expect(control).not.toHaveBeenCalled();
    await expect(calls.sample(async () => "late")).resolves.toBeUndefined();
    await expect(calls.user(async () => "late")).rejects.toMatchObject({ code: "revoked" });
  });

  it("releases a failed native call without starving the waiting control", async () => {
    const calls = new EvidenceNativeCalls(), snapshot = deferred<string>();
    const active = calls.user(() => snapshot.promise), waiting = calls.user(async () => "recovered");
    const failure = expect(active).rejects.toThrow("capture failed");
    snapshot.reject(new Error("capture failed"));
    await failure;
    await expect(waiting).resolves.toBe("recovered");
    await expect(calls.user(async () => "next")).resolves.toBe("next");
  });
});
