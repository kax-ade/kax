import { describe, expect, it, vi } from "vitest";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

/**
 * `session.taskOutput`, the windowed read of a background shell's output
 * (`docs/superpowers/specs/2026-09-07-claude-shells-design.md` §2.5). Its own file for the reason
 * `controller.history.test.ts` is: the fake `send` here answers `true`, so the command is measured
 * rather than the fake's `undefined`.
 */
function makeEngine() {
  const handlers = new Set<(e: any) => void>();
  return {
    send: vi.fn(() => true),
    onEvent(fn: any) {
      handlers.add(fn);
      return () => handlers.delete(fn);
    },
    sendBinary: vi.fn(() => false),
    onBinary: vi.fn(() => () => {}),
    canReceiveBinary: () => true,
    connect: vi.fn(),
    connectWith: vi.fn(),
    disconnect: vi.fn(),
    transportInfo: () => undefined,
    status: () => "connected" as const,
    emit(e: any) {
      for (const fn of [...handlers]) fn(e);
    },
  };
}

function harness(options: { fsTimeoutMs?: number } = {}) {
  const engine = makeEngine();
  const store = createSessionStore();
  const controller = createController(store, engine as any, options);
  const sent = () => (engine.send.mock.calls.at(-1) as unknown as any[] | undefined)?.[0];
  return { engine, controller, sent, store };
}

function seedSession(store: ReturnType<typeof createSessionStore>, sessionId: string, machineId = "m-1") {
  store.getState().applyEvent({
    type: "session.list.result",
    sessions: [
      {
        sessionId,
        machineId,
        vendor: "claude",
        adapterId: "claude-tail",
        cwd: "/repo",
        state: "alive",
        status: "idle",
        lastSeq: 0,
        createdAt: "2026-08-20T10:00:00.000Z",
        modifiedAt: "2026-08-20T10:00:00.000Z",
      } as any,
    ],
  } as any);
}

describe("controller session.taskOutput", () => {
  it("asks the session's machine for the task, passing the offset through verbatim", async () => {
    const { controller, engine, sent, store } = harness();
    seedSession(store, "s-1");

    const first = controller.readTaskOutput("s-1", "bn0zrmlgx");
    const cmd = sent();
    expect(cmd).toMatchObject({ type: "session.taskOutput", machineId: "m-1", sessionId: "s-1", taskId: "bn0zrmlgx" });
    expect(cmd.offset).toBeUndefined();
    engine.emit({ type: "session.taskOutput.result", requestId: cmd.requestId, machineId: "m-1", sessionId: "s-1", taskId: "bn0zrmlgx", text: "building…\n", offset: 10, size: 10 });
    await expect(first).resolves.toEqual({ text: "building…\n", offset: 10, size: 10 });

    void controller.readTaskOutput("s-1", "bn0zrmlgx", 10);
    expect(sent().offset).toBe(10);
  });

  /** Settled strictly by `requestId`: a reply to some other read leaves this one waiting. */
  it("ignores a reply to a different request and rejects one that carries an error", async () => {
    const { controller, engine, sent, store } = harness();
    seedSession(store, "s-1");
    const p = controller.readTaskOutput("s-1", "bn0zrmlgx");
    const cmd = sent();
    engine.emit({ type: "session.taskOutput.result", requestId: "someone-else", machineId: "m-1", sessionId: "s-1", taskId: "bn0zrmlgx", text: "x", offset: 1, size: 1 });
    engine.emit({ type: "session.taskOutput.result", requestId: cmd.requestId, machineId: "m-1", sessionId: "s-1", taskId: "bn0zrmlgx", text: "", offset: 0, size: 0, error: "not found" });
    await expect(p).rejects.toThrow("not found");
  });

  /** A daemon that predates the command answers nothing; the deadline is what says so. */
  it("rejects on the deadline, and when the frame never left", async () => {
    vi.useFakeTimers();
    try {
      const { controller, store } = harness({ fsTimeoutMs: 50 });
      seedSession(store, "s-1");
      const p = controller.readTaskOutput("s-1", "bn0zrmlgx");
      const settled = p.catch((err: Error) => err.message);
      await vi.advanceTimersByTimeAsync(60);
      await expect(settled).resolves.toMatch(/timeout/u);
    } finally {
      vi.useRealTimers();
    }

    const { controller, engine, store } = harness();
    seedSession(store, "s-1");
    engine.send.mockReturnValueOnce(false as never);
    await expect(controller.readTaskOutput("s-1", "bn0zrmlgx")).rejects.toThrow(/not sent/u);
  });

  it("rejects when the session names no machine", async () => {
    const { controller } = harness();
    await expect(controller.readTaskOutput("s-nowhere", "bn0zrmlgx")).rejects.toThrow(/no machine/u);
  });
  // The machine-departure case lives in `controller.machine-departure.test.ts`, beside history's.
});
