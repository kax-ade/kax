import { describe, expect, it, vi } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { Engine } from "../engine/engine.js";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

function harness() {
  const handlers = new Set<(event: DaemonEventMsg) => void>();
  const send = vi.fn((_command: ClientCommandMsg) => true);
  const engine = {
    send,
    onEvent(fn: (event: DaemonEventMsg) => void) { handlers.add(fn); return () => handlers.delete(fn); },
    sendBinary: vi.fn(() => false), onBinary: vi.fn(() => () => {}),
    canReceiveBinary: () => true, connect: vi.fn(), connectWith: vi.fn(), disconnect: vi.fn(),
    transportInfo: () => undefined, status: () => "connected" as const,
  };
  const controller = createController(createSessionStore(), engine as unknown as Engine);
  return { controller, send, emit: (event: DaemonEventMsg) => { for (const fn of handlers) fn(event); } };
}

describe("controller Codex daemon restart", () => {
  it("waits for the correlated answer from the addressed machine", async () => {
    const { controller, send, emit } = harness();
    const done = vi.fn();
    const result = controller.restartMachineCodexDaemon("m-2");
    void result.then(done);
    const command = send.mock.calls[0]![0];
    expect(command.type).toBe("machine.codexDaemon.restart");
    if (command.type !== "machine.codexDaemon.restart") throw new Error("wrong command");
    expect(command.machineId).toBe("m-2");
    emit({ type: "machine.codexDaemon.result", machineId: "m-other", requestId: command.requestId });
    emit({ type: "machine.codexDaemon.result", machineId: "m-2", requestId: "unrelated" });
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    emit({ type: "machine.codexDaemon.result", machineId: "m-2", requestId: command.requestId });
    await expect(result).resolves.toBeUndefined();
  });

  it("renders the daemon's command refusal as a rejected promise", async () => {
    const { controller, send, emit } = harness();
    const result = controller.restartMachineCodexDaemon("m-2");
    const command = send.mock.calls[0]![0];
    if (command.type !== "machine.codexDaemon.restart") throw new Error("wrong command");
    emit({ type: "session.event", sessionId: "vcs", seq: -1, ts: "2026-10-06T00:00:00Z",
      requestId: command.requestId, event: { kind: "error", data: { message: "only the machine's owner can restart" } } });
    await expect(result).rejects.toThrow("only the machine's owner");
  });

  it("reports a disconnected machine immediately", async () => {
    const { controller, send } = harness();
    send.mockReturnValue(false);
    await expect(controller.restartMachineCodexDaemon("m-2")).rejects.toThrow("no connection to this machine");
  });

  it("bounds a daemon that never answers", async () => {
    vi.useFakeTimers();
    try {
      const { controller } = harness();
      const result = controller.restartMachineCodexDaemon("m-2");
      const rejected = expect(result).rejects.toThrow("timeout");
      await vi.advanceTimersByTimeAsync(40_000);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });
});
