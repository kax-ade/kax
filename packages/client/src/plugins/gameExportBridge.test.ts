import { afterEach, expect, it, vi } from "vitest";
import { createHash, webcrypto } from "node:crypto";
import { PluginBridgeSession, resetPluginBridgeMethods } from "../workbench/pluginBridge.js";
import { registerGameExportBridge } from "./gameExportBridge.js";
import { resetPluginHostRuntime, setPluginHostRuntime } from "./hostRuntime.js";
import { saveStudioExport } from "../platform/studio-export.js";
vi.mock("../platform/studio-export.js", () => ({ saveStudioExport: vi.fn() }));
let dispose = () => {};
afterEach(() => { dispose(); resetPluginBridgeMethods(); resetPluginHostRuntime(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
const id = "11111111-1111-4111-8111-111111111111";
const identity = { pluginId: "cadre.game-export", contributionId: "cadre.game-export.editor", instanceId: "export", machineId: "local", sessionId: "s1", contextId: "local" };
it.each(["complete", "short", "wrong-digest", "wrong-context", "closed", "oversized", "private-error", "cancelled"])("saves only complete reviewed ZIP bytes: %s", async issue => {
  vi.stubGlobal("crypto", webcrypto);
  const bytes = new Uint8Array(256 * 1024 + 7).fill(9), sha256 = createHash("sha256").update(bytes).digest("hex");
  let local = true;
  const session = new PluginBridgeSession(identity, () => true);
  const call = vi.fn(async (_identity: unknown, _method: string, params?: unknown) => {
    if (issue === "private-error") throw new Error("secret-host-path");
    const offset = (params as { offset: number }).offset;
    if (issue === "wrong-context") local = false;
    if (issue === "closed") session.dispose();
    return { ok: true, value: { id, offset, total: bytes.length, sha256, base64: Buffer.from(issue === "short" ? bytes.subarray(0, 1) : issue === "wrong-digest" ? new Uint8Array(Math.min(256 * 1024, bytes.length - offset)) : bytes.subarray(offset, offset + 256 * 1024)).toString("base64") } };
  });
  setPluginHostRuntime({ canWrite: () => true, call, upload: async () => null, download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  vi.mocked(saveStudioExport).mockResolvedValue({ saved: issue !== "cancelled", confirmed: issue !== "cancelled" });
  dispose = registerGameExportBridge({ isLocal: () => local });
  const reply = await session.handle({ type: "cadre-plugin-bridge.call", ...identity, nonce: "save", ts: Date.now(), method: "export.save", params: { id, sha256, sizeBytes: issue === "oversized" ? 137 * 1024 * 1024 : bytes.length } });
  expect(saveStudioExport).toHaveBeenCalledTimes(issue === "complete" || issue === "cancelled" ? 1 : 0);
  if (issue === "complete") {
    const [name, mime, saved] = vi.mocked(saveStudioExport).mock.calls[0]!;
    expect([name, mime]).toEqual(["game-export.zip", "application/zip"]);expect(saved).toEqual(bytes);
    expect(call.mock.calls.map(([, , params]) => (params as { offset: number }).offset)).toEqual([0, 256 * 1024]);
  }
  if (reply?.type === "cadre-plugin-bridge.result") {
    const result = JSON.parse(new TextDecoder().decode((reply.result as { bytes: ArrayBuffer }).bytes));
    expect(JSON.stringify(result)).not.toContain("secret-host-path");
    if (issue === "cancelled") expect(result.value.saved).toBe(false);
  }
  session.dispose();
});
it("keeps the native dialog authorization tied to the originating frame", async () => {
  vi.stubGlobal("crypto", webcrypto);
  const bytes = new Uint8Array([1]), sha256 = createHash("sha256").update(bytes).digest("hex");
  setPluginHostRuntime({ canWrite: () => true, call: async () => ({ ok: true, value: { id, offset: 0, total: 1, sha256, base64: "AQ==" } }), upload: async () => null,
    download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  let resolve!: (value: { saved: boolean; confirmed: boolean }) => void;
  vi.mocked(saveStudioExport).mockImplementation(async () => new Promise(r => { resolve = r; }));
  dispose = registerGameExportBridge({ isLocal: () => true });
  const session = new PluginBridgeSession(identity, () => true);
  const pending = session.handle({ type: "cadre-plugin-bridge.call", ...identity, nonce: "native-save", ts: Date.now(), method: "export.save", params: { id, sha256, sizeBytes: 1 } });
  await vi.waitFor(() => expect(saveStudioExport).toHaveBeenCalledOnce());
  const authorization = vi.mocked(saveStudioExport).mock.calls[0]![3]!;
  expect(authorization.stillAuthorized()).toBe(true);
  session.dispose();expect(authorization.stillAuthorized()).toBe(false);
  resolve({ saved: false, confirmed: false });await pending;
});
