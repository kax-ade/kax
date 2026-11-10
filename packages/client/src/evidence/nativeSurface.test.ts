// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { NativeEvidenceSurface, type NativeSurfaceBinding } from "./nativeSurface.js";
import { EvidenceHistory } from "./history.js";
import { EvidenceNativeCalls } from "./nativeCalls.js";
import { SealedEvidence } from "./image.js";
import { decoder, deferred, png, scope } from "./test-support.js";
function setup() {
  let access = { scope, generation: "frame-a" } as { scope: typeof scope; generation: string } | undefined;
  let binding: NativeSurfaceBinding | undefined = { runId: "run-a", revision: "a".repeat(64), entry: "index.html", startedAt: 0, calls: new EvidenceNativeCalls() };
  const capture = vi.fn(async () => ({ mime: "image/png", base64: Buffer.from(png()).toString("base64"), width: 1, height: 1 }));
  const stop = vi.fn(async () => {}), confirmStop = vi.fn(async () => true);
  const repository = { save: vi.fn(), load: vi.fn(), list: vi.fn(async () => []), delete: vi.fn() };
  const history = new EvidenceHistory();
  const surface = new NativeEvidenceSurface({ pluginId: "cadre.game-preview", contributionId: "editor", surfaceId: "tab-a", access: () => access,
    binding: () => binding, capture, stop, confirmStop, repository, history, reviewRecovery: async () => true, decode: decoder,
    now: () => 1000, elapsed: () => 1000,
    thumbnail: source => SealedEvidence.seal({ ...source.receipt, id: crypto.randomUUID(), representation: "history-thumbnail", originalSha256: source.receipt.image.sha256 }, source.copyBytes(), decoder),
  });
  return { surface, capture, stop, confirmStop, repository, history, binding: () => binding!, revoke: () => { access = undefined; }, replace: () => { binding = { ...binding!, runId: "run-b", calls: new EvidenceNativeCalls() }; } };
}
describe("native evidence surface", () => {
  it("does not resurrect an uncertain still cleared while Stop is pending", async () => {
    const { surface, stop } = setup(), pending = deferred<void>(); stop.mockImplementationOnce(() => pending.promise);
    const commenting = surface.comment(); await vi.waitFor(() => expect(stop).toHaveBeenCalled());
    surface.clear(); pending.resolve(); await expect(commenting).rejects.toMatchObject({ code: "revoked" });
    await expect(surface.retryStop()).rejects.toThrow("no uncertain stop");
  });
  it("keeps an unresolved Stop retry after its selected still is released", async () => {
    const { surface, stop } = setup(); stop.mockRejectedValueOnce(new Error("offline"));
    const result = await surface.comment(); surface.release(result.evidence!.receipt.id);
    await expect(surface.retryStop()).resolves.toMatchObject({ stopped: true });
    expect(surface.select(result.evidence!.receipt.id).receipt.id).toBe(result.evidence!.receipt.id);
    expect(stop).toHaveBeenCalledTimes(2);
  });
  it("seals the host's exact run/revision and checks decoded dimensions", async () => {
    const { surface, capture } = setup();
    const evidence = await surface.capture();
    expect(evidence.receipt.source).toEqual({ kind: "native-game", runId: "run-a", revision: "a".repeat(64), entry: "index.html" });
    expect(evidence.receipt.scope).toEqual(scope); expect(evidence.receipt.elapsedMs).toBe(1000);
    capture.mockResolvedValueOnce({ mime: "image/png", base64: Buffer.from(png()).toString("base64"), width: 20, height: 1 });
    await expect(surface.capture()).rejects.toThrow("dimensions differ");
  });
  it("cancel and failed capture leave the game running, and never send", async () => {
    const { surface, capture, confirmStop, stop } = setup();
    confirmStop.mockResolvedValueOnce(false);
    expect(await surface.comment()).toEqual({ cancelled: true }); expect(capture).not.toHaveBeenCalled(); expect(stop).not.toHaveBeenCalled();
    capture.mockRejectedValueOnce(new Error("capture failed"));
    await expect(surface.comment()).rejects.toThrow("capture failed"); expect(stop).not.toHaveBeenCalled();
  });
  it("retains still after unconfirmed stop and permits only save-frame until retry succeeds", async () => {
    const { surface, stop, binding } = setup();
    stop.mockRejectedValueOnce(new Error("daemon offline"));
    const result = await surface.comment();
    expect(result).toMatchObject({ stopped: false, problem: "daemon offline" });
    expect(surface.select(result.evidence!.receipt.id).copyBytes()).toEqual(png());
    await expect(surface.begin("comment", [result.evidence!.receipt.id], "fix")).rejects.toThrow("Confirm the stop");
    await surface.begin("frame", [result.evidence!.receipt.id], "");
    expect(surface.controller.draft?.document.kind).toBe("frame");
    expect(await surface.retryStop()).toMatchObject({ stopped: true });
    await expect(binding().calls.user(async () => "bad")).rejects.toThrow("closed");
  });
  it.each(["revoke", "replace"] as const)("discards delayed pixels after %s", async action => {
    const host = setup(), pending = deferred<Awaited<ReturnType<typeof host.capture>>>();
    host.capture.mockImplementationOnce(() => pending.promise);
    const take = host.surface.capture(); await vi.waitFor(() => expect(host.capture).toHaveBeenCalled());
    host[action](); pending.resolve({ mime: "image/png", base64: Buffer.from(png()).toString("base64"), width: 1, height: 1 });
    await expect(take).rejects.toThrow(/changed|unavailable/);
  });
  it("shares the native slot with user calls and preserves sampled thumbnails when commenting stops", async () => {
    const { surface, capture, binding } = setup();
    const pending = deferred<void>(); const active = binding().calls.user(() => pending.promise);
    surface.record(true); await surface.sample(); expect(capture).not.toHaveBeenCalled(); pending.resolve(); await active;
    surface.record(true); await surface.sample();
    const before = surface.history().receipts;
    expect(before).toHaveLength(1); expect(before[0].representation).toBe("history-thumbnail");
    const frozen = await surface.comment(); expect(frozen.stopped).toBe(true);
    expect(surface.history().recording).toBe(false); expect(surface.history().receipts).toEqual(before);
  });
  it("never admits a sample completed across recording disable/re-enable", async () => {
    const host = setup(), pending = deferred<Awaited<ReturnType<typeof host.capture>>>();
    host.capture.mockImplementationOnce(() => pending.promise); host.surface.record(true);
    const sample = host.surface.sample(); await vi.waitFor(() => expect(host.capture).toHaveBeenCalled());
    host.surface.record(false); host.surface.record(true);
    pending.resolve({ mime: "image/png", base64: Buffer.from(png()).toString("base64"), width: 1, height: 1 }); await sample;
    expect(host.surface.history().receipts).toEqual([]);
  });
});
