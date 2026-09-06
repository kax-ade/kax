import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAsepriteBridge } from "./asepriteBridge.js";
import { readAsepriteDraft, writeAsepriteDraft, forgetAsepriteDraft } from "./asepriteDrafts.js";
import { saveAsepriteExport } from "../platform/aseprite-export.js";
import { PluginBridgeSession, resetPluginBridgeMethods, type PluginBridgeCallRequest, type PluginBridgeBlobFrame, type PluginBridgeCallResult } from "../workbench/pluginBridge.js";
import { resetPluginHostRuntime, setPluginHostRuntime } from "./hostRuntime.js";
import { pluginSaveDirty, discardPluginSave } from "../workbench/pluginSaves.js";

vi.mock("./asepriteDrafts.js", async (original) => ({ ...await original<typeof import("./asepriteDrafts.js")>(), readAsepriteDraft: vi.fn(), writeAsepriteDraft: vi.fn() }));
vi.mock("../platform/aseprite-export.js", () => ({ saveAsepriteExport: vi.fn() }));

const identity = { pluginId: "aseprite", contributionId: "aseprite.editor", machineId: "machine-1", sessionId: "session-1", instanceId: "instance-1" };
let nonce = 0;
const sessions: PluginBridgeSession[] = [];
const png = () => Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII="), (c) => c.charCodeAt(0));
const documentBytes = () => {
  const bytes = new Uint8Array(128);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, bytes.length, true);
  view.setUint16(4, 0xa5e0, true);
  return bytes;
};
const request = (method: string, params: unknown = {}, override = {}): PluginBridgeCallRequest => ({
  type: "cadre-plugin-bridge.call", ...identity, nonce: `call-${++nonce}`, ts: Date.now(), method, params, ...override,
});
async function stage(session: PluginBridgeSession, bytes: Uint8Array): Promise<string> {
  const blobId = `blob-${++nonce}`;
  for (let offset = 0, seq = 0; offset < bytes.length; offset += 256 * 1024, seq++) {
    const chunk = bytes.slice(offset, offset + 256 * 1024);
    const frame: PluginBridgeBlobFrame = { type: "cadre-plugin-bridge.blob", ...identity, nonce: `chunk-${++nonce}`, ts: Date.now(), blobId, seq, final: offset + chunk.length === bytes.length, chunk: chunk.buffer };
    expect((await session.handleBlob(frame))?.type).toBe("cadre-plugin-bridge.blob.ack");
  }
  return blobId;
}
function setup(canWrite = true) {
  const sendImage = vi.fn(async () => true);
  setPluginHostRuntime({ canWrite: () => canWrite, call: async () => null, upload: async () => null,
    download: async () => ({ filename: "x", mime: "image/png", bytes: png() }), sendInput: () => true, sendImage });
  registerAsepriteBridge();
  const session = new PluginBridgeSession(identity, () => canWrite);
  sessions.push(session);
  return { session, sendImage };
}
afterEach(() => { for (const session of sessions.splice(0)) session.dispose(); discardPluginSave(identity); forgetAsepriteDraft(identity); resetPluginBridgeMethods(); resetPluginHostRuntime(); vi.resetAllMocks(); });
async function save(session: PluginBridgeSession, name: string, bytes = documentBytes()): Promise<PluginBridgeCallResult> {
  return await session.handle(request("editor.save", { name }, { bytes: new Uint8Array(bytes).buffer })) as PluginBridgeCallResult;
}

describe("Pixel Studio through the frame bridge", () => {
  it("restores bytes with the scoped name and canAsk flag; an observer can save a private draft", async () => {
    const bytes = documentBytes();
    vi.mocked(readAsepriteDraft).mockResolvedValue({ name: "hero.ase", bytes });
    const { session } = setup(false);
    const state = await session.handle(request("editor.state")) as PluginBridgeCallResult;
    expect(readAsepriteDraft).toHaveBeenCalledWith(identity, expect.any(Function));
    expect(state.result).toMatchObject({ name: "hero.ase", canAsk: false, empty: false });
    expect(new Uint8Array((state.result as { bytes: ArrayBuffer }).bytes)).toEqual(bytes);
    expect((await save(session, "hero.ase", bytes)).result).toEqual({ saved: true });
    expect(writeAsepriteDraft).toHaveBeenCalledWith(identity, { name: "hero.ase", bytes });
    expect(session.stagedBytes).toBe(0);
  });

  it("keeps quota and restore failures visible without exposing the storage error", async () => {
    const { session } = setup();
    vi.mocked(readAsepriteDraft).mockRejectedValue(new Error("private storage details"));
    const state = await session.handle(request("editor.state")) as PluginBridgeCallResult;
    expect(state.result).toEqual({ error: expect.stringContaining("existing draft has been preserved") });
    vi.mocked(writeAsepriteDraft).mockRejectedValue(new DOMException("private quota details", "QuotaExceededError"));
    const result = await save(session, "hero.ase");
    expect(result.result).toEqual({ error: expect.stringContaining("Export the .ase file") });
  });

  it("retains the newest atomic snapshot while an earlier commit finishes", async () => {
    const { session } = setup();
    let commit!: () => void;
    vi.mocked(writeAsepriteDraft).mockImplementationOnce(() => new Promise<void>((resolve) => { commit = resolve; }));
    vi.mocked(writeAsepriteDraft).mockRejectedValueOnce(new Error("quota"));
    const first = save(session, "older");
    const latest = documentBytes(); latest[20] = 27;
    await save(session, "latest", latest);
    commit();
    await first;
    expect(pluginSaveDirty(identity)).toBe(true);
    const state = await session.handle(request("editor.state")) as PluginBridgeCallResult;
    expect(state.result).toMatchObject({ name: "latest" });
    expect(new Uint8Array((state.result as { bytes: ArrayBuffer }).bytes)).toEqual(latest);
  });

  it("restores the latest accepted draft after storage fails and the frame is replaced", async () => {
    const { session } = setup();
    vi.mocked(readAsepriteDraft).mockResolvedValue({ name: "older", bytes: documentBytes() });
    vi.mocked(writeAsepriteDraft).mockRejectedValue(new DOMException("quota", "QuotaExceededError"));
    const bytes = documentBytes();
    bytes[20] = 42;
    await save(session, "Walk: north / latest", bytes);
    session.dispose();
    expect(pluginSaveDirty(identity)).toBe(true);
    const nextIdentity = { ...identity, instanceId: "replacement" };
    const next = new PluginBridgeSession(nextIdentity, () => true);
    sessions.push(next);
    const state = await next.handle(request("editor.state", {}, nextIdentity)) as PluginBridgeCallResult;
    expect(state.result).toMatchObject({ name: "Walk: north / latest", empty: false, unsaved: true });
    expect(new Uint8Array((state.result as { bytes: ArrayBuffer }).bytes)).toEqual(bytes);
  });

  it("keeps failed autosave dirty after an unconfirmed browser download", async () => {
    const { session } = setup();
    vi.mocked(writeAsepriteDraft).mockRejectedValue(new Error("storage unavailable"));
    const bytes = documentBytes();
    await save(session, "hero", bytes);
    vi.mocked(saveAsepriteExport).mockResolvedValue({ saved: true, confirmed: false });
    const result = await session.handle(request("editor.download", { name: "hero.ase", mimeType: "application/octet-stream", blobId: await stage(session, bytes) })) as PluginBridgeCallResult;
    expect(pluginSaveDirty(identity)).toBe(true);
    expect(result.result).toEqual({ saved: true, confirmed: false });
  });

  it("owns a complete snapshot before a layout revokes the frame during its storage commit", async () => {
    const { session } = setup();
    let commit!: () => void;
    vi.mocked(writeAsepriteDraft).mockImplementation(() => new Promise<void>((resolve) => { commit = resolve; }));
    const bytes = new Uint8Array(1024 * 1024);
    bytes.set(documentBytes());
    new DataView(bytes.buffer).setUint32(0, bytes.length, true);
    bytes[700000] = 91;
    const saving = save(session, "latest drawing", bytes);
    // No frame round-trip is needed between dispatch and the host owning all bytes.
    expect(writeAsepriteDraft).toHaveBeenCalledWith(identity, { name: "latest drawing", bytes });
    session.dispose();
    const nextIdentity = { ...identity, instanceId: "after-layout" };
    const next = new PluginBridgeSession(nextIdentity, () => true);
    sessions.push(next);
    const state = await next.handle(request("editor.state", {}, nextIdentity)) as PluginBridgeCallResult;
    expect(new Uint8Array((state.result as { bytes: ArrayBuffer }).bytes)).toEqual(bytes);
    commit();
    await saving;
    expect(pluginSaveDirty(identity)).toBe(false);
  });

  it("exports from the host for observers and reports native cancellation", async () => {
    const { session } = setup(false);
    vi.mocked(saveAsepriteExport).mockResolvedValue({ saved: false, confirmed: false });
    const bytes = png(), blobId = await stage(session, bytes);
    const result = await session.handle(request("editor.download", { name: "hero.png", mimeType: "image/png", blobId })) as PluginBridgeCallResult;
    expect(result.result).toEqual({ saved: false, confirmed: false });
    expect(saveAsepriteExport).toHaveBeenCalledWith("hero.png", "image/png", bytes);
  });

  it("sends an intact PNG with selection context only into its own writable session", async () => {
    const { session, sendImage } = setup();
    const bytes = png(), blobId = await stage(session, bytes);
    const result = await session.handle(request("editor.ask", { prompt: "Refine the outline", fileName: "hero.png", blobId, selection: { x: 3, y: 4, width: 1, height: 1 } })) as PluginBridgeCallResult;
    expect(result.result).toEqual({ sent: true });
    expect(sendImage).toHaveBeenCalledWith(identity, "Refine the outline\n\nPixel Studio selection: x=3, y=4, width=1, height=1.", { fileName: "hero.png", bytes }, expect.any(AbortSignal));
    const forged = await session.handle(request("editor.ask", {}, { sessionId: "someone-else" }));
    expect(forged?.type).toBe("cadre-plugin-bridge.error");
    expect(sendImage).toHaveBeenCalledTimes(1);
  });

  it("rejects observer asks before an image can be sent", async () => {
    const { session, sendImage } = setup(false);
    const blobId = await stage(session, png());
    expect((await session.handle(request("editor.ask", { prompt: "paint", fileName: "hero.png", blobId })))?.type).toBe("cadre-plugin-bridge.error");
    expect(sendImage).not.toHaveBeenCalled();
  });

  it("rejects malformed images, traversal, MIME mismatch and overlarge drafts before saving or sending", async () => {
    const { session, sendImage } = setup();
    for (const bytes of [new Uint8Array([1, 2, 3]), png().slice(0, -1)]) {
      const blobId = await stage(session, bytes);
      expect((await session.handle(request("editor.ask", { prompt: "paint", fileName: "hero.png", blobId })))?.type).toBe("cadre-plugin-bridge.error");
      expect(session.stagedBytes).toBe(0);
    }
    for (const [name, mimeType] of [["../hero.png", "image/png"], ["C:hero.png", "image/png"], ["hero.png", "text/html"]]) {
      const blobId = await stage(session, png());
      expect((await session.handle(request("editor.download", { name, mimeType, blobId })))?.type).toBe("cadre-plugin-bridge.error");
    }
    const oversized = await save(session, "huge.ase", new Uint8Array(16 * 1024 * 1024 + 1));
    expect(oversized.type).toBe("cadre-plugin-bridge.error");
    expect(writeAsepriteDraft).not.toHaveBeenCalled();
    expect(saveAsepriteExport).not.toHaveBeenCalled();
    expect(sendImage).not.toHaveBeenCalled();
  });
});
