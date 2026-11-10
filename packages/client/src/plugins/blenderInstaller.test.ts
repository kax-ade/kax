import { afterEach, expect, it, vi } from "vitest";
import { PluginBridgeSession, resetPluginBridgeMethods, type PluginBridgeIdentity } from "../workbench/pluginBridge.js";
import { setPluginHostRuntime, resetPluginHostRuntime } from "./hostRuntime.js";
import { BLENDER_RELEASE, registerBlenderInstaller } from "./blenderInstaller.js";

const identity: PluginBridgeIdentity = { pluginId: "cadre.3d-previewer", contributionId: "cadre.3d-previewer.editor", instanceId: "install-tab", machineId: "m", workspacePath: "/game", contextId: "local" };
let nonce = 0;
let dispose = () => {};
afterEach(() => { dispose(); resetPluginBridgeMethods(); resetPluginHostRuntime(); });
function setup() {
  let local = true, write = true;
  const listeners = new Set<() => void>();
  const emit = () => { for (const listener of listeners) listener(); };
  const call = vi.fn(async (_id: unknown, _method: string, _params: unknown): Promise<unknown> => ({ ok: true, value: _method === "blender.program.cancelInstall" ? { cancelled: true } : {} }));
  const confirm = vi.fn(async () => true);
  setPluginHostRuntime({ canWrite: () => write, call, upload: async () => null, download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  dispose = registerBlenderInstaller({ isLocal: () => local, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); } });
  const session = new PluginBridgeSession(identity, () => write, Date.now, confirm);
  const ask = (method = "blender.program.install", params: unknown = { expectedInstall: null }, target = session) => target.handle({ type: "cadre-plugin-bridge.call", ...identity, method, params, nonce: `install-${++nonce}`, ts: Date.now() });
  return { call, confirm, session, ask, set local(v: boolean) { local = v; emit(); }, set write(v: boolean) { write = v; emit(); } };
}
it("confirms the immutable official release before native admission and always requires a gesture", async () => {
  const f = setup(); await f.ask();
  expect(f.confirm).toHaveBeenCalledWith(expect.objectContaining({ effect: "gesture", params: { expectedInstall: null, release: BLENDER_RELEASE } }), expect.any(AbortSignal));
  expect(f.call).toHaveBeenCalledWith(expect.objectContaining(identity), "blender.program.install", { expectedInstall: null, release: BLENDER_RELEASE, operationId: expect.stringMatching(/^[a-f0-9-]{36}$/) });
});
it.each([{ expectedInstall: null, release: { url: "https://evil.invalid/a" } }, { expectedInstall: null, operationId: "frame-owned" }, {}, { expectedInstall: "stale" }])("refuses hostile or stale frame options before confirmation", async params => {
  const f = setup(); await f.ask("blender.program.install", params); expect(f.confirm).not.toHaveBeenCalled(); expect(f.call).not.toHaveBeenCalled();
});
it("denied confirmation performs no native work", async () => { const f = setup(); f.confirm.mockResolvedValue(false); await f.ask(); expect(f.call).not.toHaveBeenCalled(); });
it.each(["local", "write"] as const)("refuses non-owner %s scope", async scope => { const f = setup(); f[scope] = false; await f.ask(); expect(f.call).not.toHaveBeenCalled(); });
it.each(["local", "write", "tab", "host"] as const)("latches %s loss, cancels exact owned operation, and suppresses a late executable", async scope => {
  const f = setup(); let resolve!: (s: unknown) => void;
  f.call.mockImplementation(async (_id, method) => method === "blender.program.install" ? new Promise(done => { resolve = done; }) : ({ ok: true, value: {} }));
  const pending = f.ask(); await vi.waitFor(() => expect(f.call).toHaveBeenCalledOnce());
  const operationId = (f.call.mock.calls[0][2] as { operationId: string }).operationId;
  if (scope === "tab") f.session.dispose(); else if (scope === "host") dispose(); else { f[scope] = false; f[scope] = true; }
  expect(f.call).toHaveBeenLastCalledWith(expect.objectContaining(identity), "blender.program.cancelInstall", { operationId });
  resolve({ ok: true, value: { executable: "/private/secret/Blender" } }); expect(JSON.stringify(await pending)).not.toContain("secret");
});
it("progress and cancellation are bound to a host-owned operation and cannot borrow another tab", async () => {
  const f = setup(); let resolve!: (s: unknown) => void;
  f.call.mockImplementation(async (_id, method) => method === "blender.program.install" ? new Promise(done => { resolve = done; }) : ({ ok: true, value: {} }));
  const pending = f.ask(); await vi.waitFor(() => expect(f.call).toHaveBeenCalledOnce());
  const operationId = (f.call.mock.calls[0][2] as { operationId: string }).operationId;
  await f.ask("blender.program.installation", {}); expect(f.call).toHaveBeenLastCalledWith(expect.objectContaining(identity), "blender.program.installation", { operationId });
  const otherIdentity = { ...identity, instanceId: "other-tab" }; const other = new PluginBridgeSession(otherIdentity, () => true);
  await other.handle({ type: "cadre-plugin-bridge.call", ...otherIdentity, method: "host.cancelBlenderInstall", params: {}, nonce: `other-${++nonce}`, ts: Date.now() });
  expect(f.call.mock.calls.filter(row => row[1] === "blender.program.cancelInstall")).toHaveLength(0);
  await f.ask("host.cancelBlenderInstall", {}); expect(f.call).toHaveBeenLastCalledWith(expect.objectContaining(identity), "blender.program.cancelInstall", { operationId });
  resolve({ ok: true, value: {} }); await pending; other.dispose();
});
it("same-tab concurrent installations cannot replace the original cancellation custody", async () => {
  const f = setup(); let resolve!: (s: unknown) => void;
  f.call.mockImplementation(async (_id, method) => method === "blender.program.install" ? new Promise(done => { resolve = done; }) : ({ ok: true, value: {} }));
  const pending = f.ask(); await vi.waitFor(() => expect(f.call).toHaveBeenCalledOnce()); await f.ask();
  expect(f.call).toHaveBeenCalledOnce(); resolve({ ok: true, value: {} }); await pending;
});
it("metadata reads require no confirmation and accept no frame operation identifiers", async () => {
  const f = setup(); await f.ask("blender.program.installation", {}); expect(f.confirm).not.toHaveBeenCalled(); expect(f.call).toHaveBeenCalledOnce();
  await f.ask("blender.program.installation", { operationId: crypto.randomUUID() }); expect(f.call).toHaveBeenCalledOnce();
});

it.each(["local", "write", "tab", "host"] as const)("a pending host confirmation is permanently revoked by %s loss and reinstatement", async scope => {
  const f = setup(); let approve!: (value: boolean) => void;
  f.confirm.mockImplementation(() => new Promise(done => { approve = done; }));
  const pending = f.ask(); await vi.waitFor(() => expect(f.confirm).toHaveBeenCalledOnce());
  if (scope === "tab") f.session.dispose(); else if (scope === "host") dispose(); else { f[scope] = false; f[scope] = true; }
  approve(true); await pending; expect(f.call).not.toHaveBeenCalled();
});
it.each(["false", "error"] as const)("explicit cancellation requires native acknowledgement and retries after %s without restoring authority", async failure => {
  const f = setup(); let resolve!: (value: unknown) => void; let tries = 0;
  f.call.mockImplementation(async (_id, method) => {
    if (method === "blender.program.install") return new Promise(done => { resolve = done; });
    if (++tries === 1) { if (failure === "error") throw new Error("transport lost"); return { ok: true, value: { cancelled: false } }; }
    return { ok: true, value: { cancelled: true } };
  });
  const pending = f.ask(); await vi.waitFor(() => expect(f.call).toHaveBeenCalledOnce());
  expect(await f.ask("host.cancelBlenderInstall", {})).toMatchObject({ result: { ok: true, value: { cancelled: false } } });
  expect(await f.ask("host.cancelBlenderInstall", {})).toMatchObject({ result: { ok: true, value: { cancelled: true } } });
  resolve({ ok: true, value: { executable: "/private/secret/Blender" } }); expect(JSON.stringify(await pending)).not.toContain("secret");
});

it("custody observation spans settled confirmation through the handler-entry microtask", async () => {
  const f = setup();
  const seam = f.session as unknown as { confirmCall(...args: unknown[]): Promise<boolean> };
  const original = seam.confirmCall.bind(f.session);
  vi.spyOn(seam, "confirmCall").mockImplementation(async (...args) => {
    const granted = await original(...args);
    f.local = false; f.local = true;
    return granted;
  });
  await f.ask(); expect(f.confirm).toHaveBeenCalledOnce(); expect(f.call).not.toHaveBeenCalled();
});
