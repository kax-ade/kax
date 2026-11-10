import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";
function harness() {
  const handlers = new Set<(event: DaemonEventMsg) => void>();
  const engine = { send: vi.fn((_command: ClientCommandMsg) => true), onEvent: (handler: (event: DaemonEventMsg) => void) => { handlers.add(handler); return () => handlers.delete(handler); }, sendBinary: vi.fn(() => false), onBinary: vi.fn(() => () => {}), canReceiveBinary: () => true, connect: vi.fn(), connectWith: vi.fn(), disconnect: vi.fn(), transportInfo: () => undefined, status: () => "connected" as const };
  const store = createSessionStore(), controller = createController(store, engine as unknown as Parameters<typeof createController>[1], { fsTimeoutMs: 1 });
  const command = () => { const sent = engine.send.mock.calls.at(-1)![0]; if (sent.type !== "project.inspect") throw new Error("Unexpected command"); return sent; };
  const emit = (event: DaemonEventMsg) => { for (const handler of handlers) handler(event); };
  return { controller, engine, command, emit };
}
afterEach(() => { vi.useRealTimers(); });
describe("read-only project inspection controller", () => {
  it("addresses one machine and ignores another machine's result with the same request ID", async () => {
    const f = harness(), promise = f.controller.inspectProject("m1", "/selected"), command = f.command(); let settled = false; void promise.then(() => { settled = true; });
    expect(command).toMatchObject({ type: "project.inspect", machineId: "m1", path: "/selected" });
    f.emit({ type: "project.inspect.result", machineId: "m2", requestId: command.requestId, error: "Wrong machine" }); await Promise.resolve(); expect(settled).toBe(false);
    f.emit({ type: "project.inspect.result", machineId: "m1", requestId: command.requestId, inspection: { path: "/selected", registrationRoot: "/repo", vcs: "git", candidates: [], nestedRepositories: ["/selected/vendor"], configurationPaths: ["/repo/.claude"], incomplete: false, warnings: [] } });
    await expect(promise).resolves.toMatchObject({ inspection: { registrationRoot: "/repo" } });
  });
  it("settles an owner refusal only on its own correlated request", async () => {
    const f = harness(), first = f.controller.inspectProject("m1", "/one"), one = f.command(), second = f.controller.inspectProject("m1", "/two"), two = f.command();
    const rejected = expect(first).rejects.toThrow(/owner/);
    f.emit({ type: "session.event", sessionId: "vcs", seq: -1, ts: "2026-11-06T00:00:00Z", requestId: one.requestId, event: { kind: "error", data: { message: "Only the machine owner may inspect folders" } } }); await rejected;
    f.emit({ type: "project.inspect.result", machineId: "m1", requestId: two.requestId, error: "Missing folder" }); await expect(second).resolves.toMatchObject({ error: "Missing folder" });
  });
  it("rejects unsent and unsupported-daemon requests without hanging", async () => {
    const f = harness(); f.engine.send.mockReturnValue(false); await expect(f.controller.inspectProject("m1", "/one")).rejects.toThrow(/No connection/);
    f.engine.send.mockReturnValue(true); vi.useFakeTimers(); const promise = f.controller.inspectProject("m1", "/two"), rejected = expect(promise).rejects.toThrow(/timed out/); await vi.advanceTimersByTimeAsync(30_001); await rejected;
  });
});
