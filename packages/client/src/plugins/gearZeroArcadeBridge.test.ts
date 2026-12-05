import { afterEach, expect, it, vi } from "vitest";
import { PluginBridgeSession, resetPluginBridgeMethods, type PluginBridgeIdentity, type PluginConfirmRequest } from "../workbench/pluginBridge.js";
import { registerGearZeroArcadeBridge } from "./gearZeroArcadeBridge.js";
import { resetPluginHostRuntime, setPluginHostRuntime } from "./hostRuntime.js";

let dispose = () => {};
afterEach(() => { dispose(); resetPluginBridgeMethods(); resetPluginHostRuntime(); vi.restoreAllMocks(); });
const identity: PluginBridgeIdentity = { pluginId: "cadre.gear-zero-sync", contributionId: "cadre.gear-zero-sync.arcade", instanceId: "arcade-test", machineId: "local", workspacePath: "/game", contextId: "local" };
const prepared = { token: "native-review", snapshot: { server: "https://gearzero.ai", accountId: "owner", gameId: "game", title: "Garden", uploadedVersion: { id: "v2", number: 2 } }, action: "publish" };
function setup(confirm?: ConstructorParameters<typeof PluginBridgeSession>[3]) {
  const call = vi.fn(async (_identity: unknown, method: string) => method === "arcade.prepare" ? { ok: true, value: prepared } : { ok: true, value: { committed: true } });
  setPluginHostRuntime({ canWrite: () => true, call, upload: async () => null, download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  dispose = registerGearZeroArcadeBridge({ isLocal: () => true });
  const session = new PluginBridgeSession(identity, () => true, () => Date.now(), confirm);
  const request = (method: string, params: unknown = {}, nonce = method) => session.handle({ type: "cadre-plugin-bridge.call", ...identity, method, params, nonce, ts: Date.now() });
  return { call, session, request };
}
it("prepares without effects, shows native game/version disclosure every time and forwards only the cached token/context", async () => {
  const confirm = vi.fn((_request: PluginConfirmRequest) => true), { call, session, request } = setup(confirm);
  await request("arcade.prepare", { action: "publish", project: "chosen" });
  expect(confirm).not.toHaveBeenCalled();
  await request("arcade.commit", { token: prepared.token, project: "injected", environment: "https://evil.invalid", text: "Fake harmless text" });
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(confirm.mock.calls[0]![0]).toMatchObject({ effect: "gesture", params: { text: expect.stringContaining("Garden (game)") } });
  expect(confirm.mock.calls[0]![0].params).toMatchObject({ text: expect.stringContaining("2 (v2)") });
  expect(confirm.mock.calls[0]![0].params).toMatchObject({ text: expect.stringContaining("https://gearzero.ai") });
  expect(call).toHaveBeenLastCalledWith(identity, "arcade.commit", { token: prepared.token, project: "chosen", environment: "https://gearzero.ai" });
  await request("arcade.commit", { token: prepared.token }, "replay");
  expect(call.mock.calls.filter(([, method]) => method === "arcade.commit")).toHaveLength(1); session.dispose();
});
it.each(["refuse", "missing-surface", "closed", "unprepared", "expired"])("never performs a public call when the host gate is %s", async mode => {
  let answer!: (v: boolean) => void;
  const pending = new Promise<boolean>(resolve => { answer = resolve; });
  const confirm = mode === "missing-surface" ? undefined : vi.fn(() => mode === "closed" ? pending : mode === "expired");
  const { call, session, request } = setup(confirm);
  if (mode !== "unprepared") await request("arcade.prepare", { action: "publish" });
  if (mode === "expired") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_001);
  const result = request("arcade.commit", { token: prepared.token });
  if (mode === "closed") { await Promise.resolve(); session.dispose(); answer(true); }
  await result;
  expect(call.mock.calls.filter(([, method]) => method === "arcade.commit")).toHaveLength(0); session.dispose();
});
it("does not admit commit from the private Sync editor", async () => {
  const { call, session } = setup(() => true);
  const other = new PluginBridgeSession({ ...identity, contributionId: "cadre.gear-zero-sync.editor" }, () => true, undefined, () => true);
  await other.handle({ type: "cadre-plugin-bridge.call", ...identity, contributionId: "cadre.gear-zero-sync.editor", method: "arcade.commit", params: { token: prepared.token }, nonce: "no", ts: Date.now() });
  expect(call).not.toHaveBeenCalled(); session.dispose(); other.dispose();
});
