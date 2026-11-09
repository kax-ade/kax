import { describe, expect, it, vi } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { Engine } from "../engine/engine.js";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

/** Private account operations are correlated per request and machine, refused by message. */

function harness(fsTimeoutMs = 30_000) {
  const handlers = new Set<(event: DaemonEventMsg) => void>();
  const send = vi.fn((_command: ClientCommandMsg) => true);
  const engine = {
    send,
    onEvent(fn: (event: DaemonEventMsg) => void) { handlers.add(fn); return () => handlers.delete(fn); },
    sendBinary: vi.fn(() => false), onBinary: vi.fn(() => () => {}),
    canReceiveBinary: () => true, connect: vi.fn(), connectWith: vi.fn(), disconnect: vi.fn(),
    transportInfo: () => undefined, status: () => "connected" as const,
  };
  const store = createSessionStore();
  const controller = createController(store, engine as unknown as Engine, { fsTimeoutMs });
  return { controller, store, send, emit: (event: DaemonEventMsg) => { for (const fn of handlers) fn(event); } };
}


describe("private account controller correlation", () => {
  it("classifies local connection failures and owner refusals without matching English", async () => {
    const { controller, send, emit } = harness(10);
    send.mockReturnValueOnce(false);
    await expect(controller.readMachineProviderAccounts!("m-1")).rejects.toMatchObject({ code: "disconnected" });
    await expect(controller.readMachineProviderAccounts!("m-1")).rejects.toMatchObject({ code: "timeout" });
    const denied = controller.readMachineProviderAccounts!("m-1");
    const cmd = send.mock.calls.at(-1)![0];
    if (cmd.type !== "machine.providerAccounts.read") throw new Error(cmd.type);
    emit({ type: "session.event", sessionId: "vcs", seq: -1, ts: "2026-11-06T00:00:00Z", requestId: cmd.requestId, event: { kind: "error", data: { message: "owner permission changed", denied: "native-account-owner-required" } } });
    await expect(denied).rejects.toMatchObject({ code: "forbidden" });
  });
  it("accepts only matching request and machine and never puts accounts onto the public roster", async () => {
    const { controller, store, send, emit } = harness();
    const publicState = store.getState();
    const done = vi.fn();
    const result = controller.readMachineProviderAccounts!("m-1");
    void result.then(done);
    const cmd = send.mock.calls[0]![0];
    if (cmd.type !== "machine.providerAccounts.read") throw new Error(cmd.type);
    const answer = { type: "machine.providerAccounts.result" as const, machineId: "other", requestId: cmd.requestId, revision: "1", accounts: [{ id: "00000000-0000-4000-8000-000000000001", vendor: "codex" as const, name: "Private account", retired: false, sealed: true, loginPending: false }], selected: [] };
    emit(answer);
    emit({ ...answer, machineId: "m-1", requestId: "wrong" });
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    emit({ ...answer, machineId: "m-1" });
    await expect(result).resolves.toMatchObject({ machineId: "m-1" });
    expect(store.getState()).toBe(publicState);
  });
  it("sends explicit alternate and ambient selections without retrying on refusal", async () => {
    const { controller, send, emit } = harness();
    const result = controller.selectMachineProviderAccount!("m-1", "codex", "00000000-0000-4000-8000-000000000001");
    const cmd = send.mock.calls[0]![0];
    if (cmd.type !== "machine.providerAccounts.select") throw new Error(cmd.type);
    expect(cmd.accountId).toBe("00000000-0000-4000-8000-000000000001");
    emit({ type: "session.event", sessionId: "vcs", seq: -1, ts: "2026-11-06T00:00:00Z", requestId: cmd.requestId, event: { kind: "error", data: { message: "owner required" } } });
    await expect(result).rejects.toThrow("owner required");
    expect(send).toHaveBeenCalledTimes(1);
    const ambient = controller.selectMachineProviderAccount!("m-1", "codex");
    const next = send.mock.calls[1]![0];
    expect(next).not.toHaveProperty("accountId");
    if (next.type !== "machine.providerAccounts.select") throw new Error(next.type);
    emit({ type: "machine.providerAccounts.result", machineId: "m-1", requestId: next.requestId, revision: "2", accounts: [], selected: [] });
    await ambient;
  });
});
