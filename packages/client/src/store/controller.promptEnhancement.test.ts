import { describe, it, expect, vi } from "vitest";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

/**
 * Prompt enhancement's controller half (#1001): the settings pair, which files every answer on the
 * machine row the composer reads, and `prompt.enhance`, whose cancel answers at once.
 */
function makeEngine() {
  const handlers = new Set<(e: any) => void>();
  return {
    send: vi.fn((_command: any) => true),
    onEvent(fn: any) { handlers.add(fn); return () => handlers.delete(fn); },
    sendBinary: vi.fn(() => false),
    onBinary: vi.fn(() => () => {}),
    canReceiveBinary: () => true,
    connect: vi.fn(),
    connectWith: vi.fn(),
    disconnect: vi.fn(),
    transportInfo: () => undefined,
    status: () => "connected" as const,
    emit(e: any) { for (const fn of [...handlers]) fn(e); },
  };
}

function harness(options: { fsTimeoutMs?: number; enhanceTimeoutMs?: number } = {}) {
  const engine = makeEngine();
  const store = createSessionStore();
  store.getState().setMachines([
    { machineId: "m-1", name: "m-1", online: true, capabilities: ["claude"], lastSeenAt: "2026-09-27T00:00:00.000Z" },
  ]);
  const controller = createController(store, engine as any, options);
  const sent = () => (engine.send.mock.calls.at(-1) as unknown as any[] | undefined)?.[0];
  return { engine, controller, sent, store };
}

const SETTINGS = { enabled: true, vendor: "claude" as const, model: "claude-sonnet-5" };

describe("controller prompt enhancement settings", () => {
  it("reads, resolves on the matching result, and files it on the machine row", async () => {
    const { controller, engine, sent, store } = harness();
    const read = controller.readPromptEnhancement("m-1");
    const cmd = sent();
    expect(cmd).toMatchObject({ type: "machine.promptEnhancement.read", machineId: "m-1" });
    engine.emit({ type: "machine.promptEnhancement.result", machineId: "m-1", requestId: cmd.requestId, settings: SETTINGS, version: "v1", ready: true, planReview: true, ideaChat: true });
    await expect(read).resolves.toEqual({ settings: SETTINGS, version: "v1", ready: true, planReview: true, ideaChat: true });
    expect(store.getState().machines.get("m-1")?.promptEnhancement?.ideaChat).toBe(true);
    expect(store.getState().machines.get("m-1")?.promptEnhancement?.planReview).toBe(true);
    expect(store.getState().machines.get("m-1")?.promptEnhancement?.ready).toBe(true);
  });

  it("writes with the version it was computed from, and a refusal rejects", async () => {
    const { controller, engine, sent } = harness();
    const write = controller.writePromptEnhancement("m-1", SETTINGS, "v1");
    const cmd = sent();
    expect(cmd).toMatchObject({ type: "machine.promptEnhancement.write", machineId: "m-1", settings: SETTINGS, expectedVersion: "v1" });
    engine.emit({
      type: "session.event", sessionId: "vcs", seq: -1, ts: "2026-09-27T00:00:00.000Z", requestId: cmd.requestId,
      event: { kind: "error", data: { message: "only the machine's owner can change its prompt enhancement settings" } },
    });
    await expect(write).rejects.toThrow(/only the machine's owner/);
  });

  it("files an uncorrelated broadcast, so another window's save reaches this composer", () => {
    const { engine, store } = harness();
    engine.emit({ type: "machine.promptEnhancement.result", machineId: "m-1", settings: { enabled: false }, version: "v2", ready: false, blocked: "disabled" });
    expect(store.getState().machines.get("m-1")?.promptEnhancement).toEqual({ settings: { enabled: false }, version: "v2", ready: false, blocked: "disabled" });
  });
});

describe("controller prompt.enhance", () => {
  it("sends the draft to the named machine and resolves with the daemon's answer, errors included", async () => {
    const { controller, engine, sent } = harness();
    const p = controller.enhancePrompt("m-1", "fix it", { context: "Claude chat in ~/app" });
    const cmd = sent();
    expect(cmd).toMatchObject({ type: "prompt.enhance", machineId: "m-1", draft: "fix it", context: "Claude chat in ~/app" });
    engine.emit({ type: "prompt.enhance.result", machineId: "m-1", requestId: cmd.requestId, outcome: "error", error: { code: "timeout", message: "timed out" } });
    await expect(p).resolves.toMatchObject({ outcome: "error", error: { code: "timeout" } });
  });

  it("cancels on abort: sends prompt.enhance.cancel, answers cancelled at once, and drops the late answer", async () => {
    const { controller, engine, sent } = harness();
    const abort = new AbortController();
    const p = controller.enhancePrompt("m-1", "fix it", { signal: abort.signal });
    const cmd = sent();
    abort.abort();
    expect(sent()).toEqual({ type: "prompt.enhance.cancel", machineId: "m-1", requestId: cmd.requestId });
    await expect(p).resolves.toMatchObject({ outcome: "cancelled", requestId: cmd.requestId });
    // An answer that crossed the cancel on the wire finds nothing and changes nothing.
    engine.emit({ type: "prompt.enhance.result", machineId: "m-1", requestId: cmd.requestId, outcome: "ok", text: "late" });
  });

  it("sends nothing for a signal that was aborted before the call", async () => {
    const { controller, engine } = harness();
    const abort = new AbortController();
    abort.abort();
    await expect(controller.enhancePrompt("m-1", "x", { signal: abort.signal })).resolves.toMatchObject({ outcome: "cancelled" });
    expect(engine.send).not.toHaveBeenCalled();
  });

  it("rejects when nothing answers in time", async () => {
    vi.useFakeTimers();
    try {
      const { controller } = harness({ enhanceTimeoutMs: 1000 });
      const p = controller.enhancePrompt("m-1", "x");
      vi.advanceTimersByTime(1001);
      await expect(p).rejects.toThrow(/timeout/);
    } finally {
      vi.useRealTimers();
    }
  });
});


it("forwards an explicit plan purpose and preserves the daemon's acknowledgement", async () => {
  const { controller, engine, sent } = harness();
  const plan = controller.enhancePrompt("m-1", "fix parser", { purpose: "plan", expectedSettingsVersion: "v1" });
  const cmd = sent();
  expect(cmd).toMatchObject({ type: "prompt.enhance", purpose: "plan", draft: "fix parser", expectedSettingsVersion: "v1" });
  engine.emit({ type: "prompt.enhance.result", machineId: "m-1", requestId: cmd.requestId, outcome: "ok", purpose: "plan", text: "review me" });
  await expect(plan).resolves.toMatchObject({ purpose: "plan", text: "review me" });
});


it("forwards a distinct idea purpose with the current settings version", async () => {
  const { controller, engine, sent } = harness();
  const pending = controller.enhancePrompt("m-1", "design a garden", { purpose: "idea", expectedSettingsVersion: "v1" });
  const cmd = sent(); expect(cmd).toMatchObject({ type: "prompt.enhance", purpose: "idea", expectedSettingsVersion: "v1" });
  engine.emit({ type: "prompt.enhance.result", machineId: "m-1", requestId: cmd.requestId, outcome: "ok", purpose: "idea", text: '{"reply":"Consider a rooftop"}' });
  await expect(pending).resolves.toMatchObject({ purpose: "idea" });
});

it("supports exclusive handover directory creation while retaining recursive defaults", async () => {
  const { controller, engine, sent } = harness();
  for (const options of [undefined, { recursive: false }]) {
    const pending = controller.makeDir("m-1", "/games/new-game", options), cmd = sent();
    expect(cmd).toMatchObject({ type: "fs.mkdir", machineId: "m-1", path: "/games/new-game", recursive: options?.recursive ?? true });
    engine.emit({ type: "fs.mkdir.result", machineId: "m-1", requestId: cmd.requestId, path: cmd.path }); await pending;
  }
});
