import { beforeEach, expect, it, vi } from "vitest";
import { MESSAGE_CONFIRM, MESSAGE_QUOTE, reviewMessageCoins } from "./gearZeroMessageCoins.js";
import { confirmPluginAction } from "./pluginConfirm.js";
import type { PluginHostRuntime } from "./hostRuntime.js";
vi.mock("./pluginConfirm.js", () => ({ confirmPluginAction: vi.fn(), MESSAGE_COINS_EFFECT: "plugin.confirm.effectMessageCoins" }));
const identity = { pluginId: "cadre.gear-zero-assets", contributionId: "cadre.gear-zero-assets.editor", machineId: "local", sessionId: "native-chat", workspacePath: "/native/project" };
const quote = { token: "a".repeat(32), kind: "send", text: "draw a forest, use fifty coins", words: null, limit: 50, spent: 0, held: 0, remaining: 50, coins: 100, server: "https://gearzero.ai", accountId: "owner-account", sessionId: identity.sessionId, machineId: identity.machineId, project: identity.workspacePath };
function fixture(delta = {}) {
  const call = vi.fn(async (_identity: unknown, method: string, _params?: unknown): Promise<unknown> => method === MESSAGE_QUOTE ? { ok: true, value: { ...quote, ...delta } } : { ok: true, value: { submitted: true } });
  const canWrite = vi.fn(() => true), dispatching = vi.fn(), controller = new AbortController();
  return { call, canWrite, runtime: { call, canWrite } as unknown as PluginHostRuntime, dispatching, controller, params: { text: quote.text, limit: 50, environment: quote.server } };
}
beforeEach(() => { vi.mocked(confirmPluginAction).mockReset().mockResolvedValue(true); });
it("requires a financial gesture disclosing exact text and every spending scope before the single Send", async () => {
  const f = fixture(); await reviewMessageCoins(f.runtime, identity, f.params, f.controller.signal, f.dispatching);
  const shown = vi.mocked(confirmPluginAction).mock.calls[0][0];
  expect(shown.effect).toBe("gesture");
  for (const text of [quote.text, quote.accountId, quote.server, quote.project, quote.sessionId, "Spent: 0; held: 0; remaining: 50", "Balance read: 100", `Machine: ${quote.machineId}`]) expect((shown.params as { text: string }).text).toContain(text);
  expect(f.dispatching).toHaveBeenCalledOnce();
  expect(f.call).toHaveBeenLastCalledWith(identity, MESSAGE_CONFIRM, { token: quote.token, environment: quote.server });
});
it("zero-budget Send seals provenance without creating financial consent", async () => {
  const f = fixture({ limit: 0, remaining: 0 }); await reviewMessageCoins(f.runtime, identity, { ...f.params, limit: 0 }, f.controller.signal, f.dispatching);
  expect(confirmPluginAction).not.toHaveBeenCalled(); expect(f.call).toHaveBeenCalledTimes(2);
});
it("cancel, teardown and lost write access submit nothing", async () => {
  for (const mode of ["cancel", "abort", "permission"]) {
    const f = fixture(); vi.mocked(confirmPluginAction).mockImplementation(async () => { if (mode === "abort") f.controller.abort(); if (mode === "permission") f.canWrite.mockReturnValue(false); return mode !== "cancel"; });
    const work = reviewMessageCoins(f.runtime, identity, f.params, f.controller.signal, f.dispatching);
    if (mode === "permission") await expect(work).rejects.toThrow("permission changed"); else await work;
    expect(f.dispatching).not.toHaveBeenCalled(); expect(f.call).toHaveBeenCalledTimes(1);
  }
});
it("rejects changed exact words, session, project, account, machine, total and token before any review", async () => {
  for (const delta of [{ text: "draw something else" }, { sessionId: "other" }, { project: "/other" }, { machineId: "remote" }, { accountId: "" }, { limit: 200 }, { remaining: 200 }, { token: "fake" }]) {
    const f = fixture(delta); await expect(reviewMessageCoins(f.runtime, identity, f.params, f.controller.signal, f.dispatching)).rejects.toThrow("did not match"); expect(f.call).toHaveBeenCalledTimes(1); expect(f.dispatching).not.toHaveBeenCalled();
  }
  expect(confirmPluginAction).not.toHaveBeenCalled();
});
it("spoken quotes remain exact and require owner review even for a zero total", async () => {
  const words = "use fifty coins", f = fixture({ kind: "spoken", words, limit: 0, remaining: 0 });
  await reviewMessageCoins(f.runtime, identity, { words, limit: 0 }, f.controller.signal, f.dispatching);
  expect(confirmPluginAction).toHaveBeenCalledOnce(); expect(f.call).toHaveBeenLastCalledWith(identity, MESSAGE_CONFIRM, { token: quote.token });
  const forged = fixture({ kind: "spoken", words: "use FIFTY coins" });
  await expect(reviewMessageCoins(forged.runtime, identity, { words, limit: 50 }, forged.controller.signal, forged.dispatching)).rejects.toThrow("did not match");
});
it("never retries an uncertain native confirmation", async () => {
  const f = fixture(); f.call.mockImplementation(async (_identity, method) => { if (method === MESSAGE_QUOTE) return { ok: true, value: quote }; throw new Error("reply lost after submit"); });
  await expect(reviewMessageCoins(f.runtime, identity, f.params, f.controller.signal, f.dispatching)).rejects.toThrow("reply lost");
  expect(f.call).toHaveBeenCalledTimes(2); expect(f.dispatching).toHaveBeenCalledOnce();
});
