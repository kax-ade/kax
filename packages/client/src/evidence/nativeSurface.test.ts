// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { NativeEvidenceSurface, type NativeSurfaceBinding } from "./nativeSurface.js";
import { EvidenceHistory } from "./history.js";
import { EvidenceNativeCalls } from "./nativeCalls.js";
import { SealedEvidence } from "./image.js";
import { decoder, deferred, png, scope } from "./test-support.js";
import { filmTime } from "./film.js";
function setup() {
  let elapsed = 1000;
  let access = { scope, generation: "frame-a" } as { scope: typeof scope; generation: string } | undefined;
  let binding: NativeSurfaceBinding | undefined = { runId: "run-a", revision: "a".repeat(64), entry: "index.html", startedAt: 0, calls: new EvidenceNativeCalls() };
  const capture = vi.fn(async () => ({ mime: "image/png", base64: Buffer.from(png()).toString("base64"), width: 1, height: 1 }));
  const stop = vi.fn(async () => {}), confirmStop = vi.fn(async () => true);
  const repository = { save: vi.fn(), load: vi.fn(), list: vi.fn(async () => []), delete: vi.fn() };
  const history = new EvidenceHistory();
  const sheet = vi.fn(async (frames: readonly SealedEvidence[], picked: SealedEvidence) => SealedEvidence.seal({ ...picked.receipt, id: "sheet-a", representation: "film-sheet", originalSha256: picked.receipt.image.sha256,
    film: { pickedId: picked.receipt.id, basis: picked.receipt.gameClock ? "game-reported" : "host-elapsed", frames: frames.map(frame => ({ id: frame.receipt.id, sha256: frame.receipt.image.sha256, timeMs: filmTime(frame.receipt), offsetMs: filmTime(frame.receipt) - filmTime(picked.receipt) })) },
  }, png(), decoder));
  const surface = new NativeEvidenceSurface({ pluginId: "cadre.game-preview", contributionId: "editor", surfaceId: "tab-a", access: () => access,
    binding: () => binding, capture, stop, confirmStop, repository, history, sheet, reviewRecovery: async () => true, decode: decoder,
    now: () => 1000, elapsed: () => elapsed,
    thumbnail: source => SealedEvidence.seal({ ...source.receipt, id: crypto.randomUUID(), representation: "history-thumbnail", originalSha256: source.receipt.image.sha256 }, source.copyBytes(), decoder),
  });
  return { surface, capture, stop, confirmStop, repository, history, sheet, advance: (ms: number) => { elapsed += ms; }, binding: () => binding!, revoke: () => { access = undefined; }, replace: () => { binding = { ...binding!, runId: "run-b", calls: new EvidenceNativeCalls() }; } };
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
  it("never admits a JPEG as a raw native capture, including one labelled PNG", async () => {
    const { surface, capture } = setup();
    const base64 = Buffer.from([255, 216, 255, 192, 0, 8, 8, 0, 2, 0, 3, 1]).toString("base64");
    capture.mockResolvedValueOnce({ mime: "image/jpeg", base64, width: 3, height: 2 });
    await expect(surface.capture()).rejects.toThrow("Invalid native evidence snapshot");
    capture.mockResolvedValueOnce({ mime: "image/png", base64, width: 3, height: 2 });
    await expect(surface.capture()).rejects.toThrow("Native game evidence must be PNG");
    expect(surface.history().receipts).toEqual([]);
  });
  it("cancel and failed capture leave the game running, and never send", async () => {
    const { surface, capture, confirmStop, stop } = setup();
    confirmStop.mockResolvedValueOnce(false);
    expect(await surface.comment()).toEqual({ cancelled: true }); expect(capture).not.toHaveBeenCalled(); expect(stop).not.toHaveBeenCalled();
    capture.mockRejectedValueOnce(new Error("capture failed"));
    await expect(surface.comment()).rejects.toThrow("capture failed"); expect(stop).not.toHaveBeenCalled();
  });
  it("allows capture behind the host dialog only after confirming the comment", async () => {
    const { surface, capture, confirmStop, stop } = setup();
    const visibleImage = await capture();
    capture.mockClear();
    capture.mockImplementation(async (...args: unknown[]) => {
      if (args[1] !== true) throw new Error("The native game is hidden");
      return visibleImage;
    });
    await expect(surface.capture()).rejects.toThrow("The native game is hidden");
    surface.record(true);
    await surface.sample();
    expect(surface.history().receipts).toEqual([]);
    expect(capture).toHaveBeenCalledTimes(2);

    const consent = deferred<boolean>();
    confirmStop.mockReturnValueOnce(consent.promise);
    const commenting = surface.comment();
    expect(confirmStop).toHaveBeenCalledOnce();
    expect(capture).toHaveBeenCalledTimes(2);
    expect(stop).not.toHaveBeenCalled();
    consent.resolve(true);
    await expect(commenting).resolves.toMatchObject({ stopped: true });
    expect(capture).toHaveBeenLastCalledWith("run-a", true);
    expect(stop).toHaveBeenCalledWith("run-a");
  });
  it.each(["revoke", "replace"] as const)("discards comment consent after %s", async action => {
    const host = setup(), consent = deferred<boolean>();
    host.confirmStop.mockReturnValueOnce(consent.promise);
    const commenting = host.surface.comment();
    expect(host.confirmStop).toHaveBeenCalledOnce();
    host[action]();
    consent.resolve(true);
    await expect(commenting).rejects.toThrow(/changed|unavailable/);
    expect(host.capture).not.toHaveBeenCalled();
    expect(host.stop).not.toHaveBeenCalled();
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
  it("does not catch up and backs off failed captures for thirty seconds", async () => {
    const host = setup(); host.surface.record(true); await host.surface.sample();
    host.advance(65); await host.surface.sample(); expect(host.capture).toHaveBeenCalledTimes(1);
    host.advance(1); await host.surface.sample(); expect(host.capture).toHaveBeenCalledTimes(2);
    host.advance(66); host.capture.mockRejectedValueOnce(new Error("busy native")); await host.surface.sample();
    host.advance(29_999); await host.surface.sample(); expect(host.capture).toHaveBeenCalledTimes(3);
    host.advance(100_000); await host.surface.sample(); await host.surface.sample(); expect(host.capture).toHaveBeenCalledTimes(4);
  });
  it("keeps game time distinct from host time and skips paused or late clocked samples", async () => {
    const host = setup(), value = { source: "game-reported", timeMs: 345, tick: 20, seed: 3, startId: null };
    const answer = await host.capture(); host.capture.mockClear();
    host.capture.mockResolvedValueOnce({ ...answer, clock: { status: "available", value }, clockAgeMs: 10 } as typeof answer);
    expect((await host.surface.capture()).receipt).toMatchObject({ elapsedMs: 1000, gameClock: value });
    host.surface.record(true);
    host.capture.mockResolvedValueOnce({ ...answer, clock: { status: "paused", value }, clockAgeMs: 10 } as typeof answer);
    await host.surface.sample(); expect(host.surface.history().receipts).toEqual([]);
    host.advance(250); host.capture.mockResolvedValueOnce({ ...answer, clock: { status: "available", value }, clockAgeMs: 101 } as typeof answer);
    await host.surface.sample(); expect(host.surface.history().receipts).toEqual([]);
    host.advance(250); host.capture.mockResolvedValueOnce({ ...answer, clock: { status: "available", value }, clockAgeMs: 99 } as typeof answer);
    await host.surface.sample(); expect(host.surface.history().receipts[0].gameClock).toEqual(value);
  });
  it("pins chronological sheet inputs, preserves their offsets and saves a comment with its sheet", async () => {
    const host = setup(); host.surface.record(true);
    for (let i = 0; i < 12; i++) { await host.surface.sample(); host.advance(100); }
    await host.surface.comment();
    const frames = host.surface.history().receipts, selected = host.surface.select(frames[5].id);
    const sheet = await host.surface.film(selected.receipt.id);
    expect(sheet.receipt.film).toMatchObject({ basis: "host-elapsed", pickedId: selected.receipt.id });
    expect(sheet.receipt.film!.frames.map(frame => frame.offsetMs)).toEqual([-300, -200, -100, 0, 100, 200, 300, 400]);
    await host.surface.begin("comment", [selected.receipt.id, sheet.receipt.id], "effect was too short", { kind: "point", x: .5, y: .5 });
    expect(host.surface.controller.draft?.document.attachments.map(receipt => receipt.representation)).toEqual(["history-thumbnail", "film-sheet"]);
    await expect(host.surface.begin("comparison", [selected.receipt.id, sheet.receipt.id], "")).rejects.toThrow();
  });
  it("releases every temporary sheet pin on failure and on late run replacement", async () => {
    const host = setup(); host.surface.record(true); await host.surface.sample();
    const id = host.surface.history().receipts[0].id;
    host.sheet.mockRejectedValueOnce(new Error("decode failed"));
    await expect(host.surface.film(id)).rejects.toThrow("decode failed");
    const pending = deferred<SealedEvidence>(); host.sheet.mockImplementationOnce(() => pending.promise);
    const film = host.surface.film(id);
    await vi.waitFor(() => expect(host.sheet).toHaveBeenCalledTimes(2));
    const frame = host.history.frames("tab-a")[0]; host.replace(); pending.resolve(frame);
    await expect(film).rejects.toThrow("changed");
    host.history.clearSurface("tab-a"); expect(host.history.byteLength).toBe(0);
  });
  it("releases partially acquired sheet pins when the global pin quota is reached", async () => {
    const host = setup(); host.surface.record(true); await host.surface.sample(); host.advance(100); await host.surface.sample();
    const id = host.surface.history().receipts[0].id;
    const retained = Array.from({ length: 127 }, () => host.history.pin("tab-a", id));
    await expect(host.surface.film(id)).rejects.toThrow("Too many pinned");
    const last = host.history.pin("tab-a", id); last.release(); retained.forEach(pin => pin.release());
    host.history.clearSurface("tab-a"); expect(host.history.byteLength).toBe(0);
  });
  it("release never revives the invalidated native lane after an uncertain stop", async () => {
    const host = setup(); host.stop.mockRejectedValueOnce(new Error("offline"));
    const result = await host.surface.comment(); expect(result.stopped).toBe(false);
    host.surface.release(result.evidence!.receipt.id);
    await expect(host.surface.capture()).rejects.toThrow("Resolve the pending stop");
    expect(() => host.surface.record(true)).toThrow("Stop is unconfirmed");
    expect(await host.surface.retryStop()).toMatchObject({ stopped: true });
    await expect(host.surface.capture()).rejects.toThrow("closed");
    const count = host.capture.mock.calls.length;
    host.surface.record(true); await host.surface.sample(); expect(host.capture).toHaveBeenCalledTimes(count);
  });
  it("permits a different historical comment while the current captured still awaits stop confirmation", async () => {
    const host = setup(), historical = await host.surface.capture(); host.stop.mockRejectedValueOnce(new Error("offline"));
    const pending = await host.surface.comment();
    await expect(host.surface.begin("comment", [pending.evidence!.receipt.id], "current")).rejects.toThrow("Confirm the stop");
    await expect(host.surface.begin("comment", [historical.receipt.id], "earlier captured pixels")).resolves.toBe(true);
  });
});
