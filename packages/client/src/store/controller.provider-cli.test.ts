import { describe, expect, it, vi } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg, MachineProviderCliPlanMsg } from "@cadre/protocol";
import type { Engine } from "../engine/engine.js";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

/** `machine.providerCli.plan` / `.update`: correlated per request and machine, refused by message. */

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

const PLAN: MachineProviderCliPlanMsg = {
  type: "machine.providerCli.planned", machineId: "m-2", requestId: "r-plan", vendor: "claude",
  command: ["/usr/local/bin/claude", "update"],
  processes: [{ pid: 9, executable: "/usr/local/bin/claude", startToken: "1.000001" }], sessions: 1, sessionIds: ["s-9"],
};

describe("controller provider CLI update", () => {
  it("resolves the plan only from the addressed machine's correlated answer", async () => {
    const { controller, send, emit } = harness();
    const done = vi.fn();
    const result = controller.planProviderCliUpdate("m-2", "codex");
    void result.then(done);
    const command = send.mock.calls[0]![0];
    if (command.type !== "machine.providerCli.plan") throw new Error(`sent ${command.type}`);
    expect(command).toMatchObject({ machineId: "m-2", vendor: "codex" });
    const plan: Omit<MachineProviderCliPlanMsg, "machineId"> = { type: "machine.providerCli.planned",
      requestId: command.requestId, vendor: "codex", command: ["codex", "update"],
      processes: [{ pid: 7, executable: "/bin/codex" }], sessions: 1, sessionIds: ["s-7"] };
    emit({ ...plan, machineId: "m-other" });
    // An update's answer with the plan's request id is not the plan's answer.
    emit({ type: "machine.providerCli.updated", machineId: "m-2", requestId: command.requestId, vendor: "codex",
      sessions: 0, ended: 0, survivors: [], unconfirmed: [], output: "" });
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    emit({ ...plan, machineId: "m-2" });
    await expect(result).resolves.toMatchObject({ processes: [{ pid: 7 }], sessions: 1 });
  });

  it("sends the confirmed plan back and resolves the update with what it closed", async () => {
    const { controller, send, emit } = harness();
    const result = controller.updateProviderCli("m-2", PLAN);
    const command = send.mock.calls[0]![0];
    if (command.type !== "machine.providerCli.update") throw new Error(`sent ${command.type}`);
    expect(command).toMatchObject({ machineId: "m-2", vendor: "claude", command: PLAN.command, processes: PLAN.processes, sessionIds: PLAN.sessionIds });
    emit({ type: "machine.providerCli.updated", machineId: "m-2", requestId: command.requestId, vendor: "claude",
      sessions: 1, ended: 3, survivors: [], unconfirmed: [], output: "updated" });
    await expect(result).resolves.toMatchObject({ ended: 3, output: "updated" });
  });

  it("hands the update's streamed output to its caller, from the addressed machine only, until it ends", async () => {
    const { controller, send, emit } = harness();
    const seen: string[] = [];
    const result = controller.updateProviderCli("m-2", PLAN, (text) => seen.push(text));
    const command = send.mock.calls[0]![0];
    if (command.type !== "machine.providerCli.update") throw new Error(`sent ${command.type}`);
    const output = (machineId: string, text: string) =>
      emit({ type: "machine.providerCli.output", machineId, requestId: command.requestId, vendor: "claude", text });
    output("m-2", "Checking for updates\n");
    output("m-other", "not this machine's\n");
    output("m-2", "Updated to 2.1.300\n");
    emit({ type: "machine.providerCli.updated", machineId: "m-2", requestId: command.requestId, vendor: "claude",
      sessions: 1, ended: 1, survivors: [], unconfirmed: [], output: "" });
    await result;
    output("m-2", "after the answer\n");
    expect(seen).toEqual(["Checking for updates\n", "Updated to 2.1.300\n"]);
  });

  it("rejects with the daemon's refusal", async () => {
    const { controller, send, emit } = harness();
    const result = controller.updateProviderCli("m-2", PLAN);
    const command = send.mock.calls[0]![0];
    if (command.type !== "machine.providerCli.update") throw new Error(`sent ${command.type}`);
    emit({ type: "session.event", sessionId: "vcs", seq: -1, ts: "2026-10-13T00:00:00Z",
      requestId: command.requestId, event: { kind: "error", data: { message: "Claude could not be updated: offline" } } });
    await expect(result).rejects.toThrow("Claude could not be updated: offline");
  });

  it("reports a disconnected machine immediately", async () => {
    const { controller, send } = harness();
    send.mockReturnValue(false);
    await expect(controller.planProviderCliUpdate("m-2", "claude")).rejects.toThrow("no connection to this machine");
  });
});
