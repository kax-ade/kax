import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginBridgeSession, resetPluginBridgeMethods, type PluginBridgeCallRequest, type PluginBridgeIdentity } from "../workbench/pluginBridge.js";
import type { PluginIdentity } from "./pluginClient.js";
import { registerGodotPlayBridge } from "./godotPlayBridge.js";
import { godotNativeRect, godotOverlayVisible, godotPlayFrame, registerGodotPlayFrame, resetGodotPlayFrames, type GodotNativeApi } from "./godotPlayNative.js";
import { resetPluginHostRuntime, setPluginHostRuntime, type PluginHostRuntime } from "./hostRuntime.js";

const IDENTITY = { pluginId: "cadre.godot-play", contributionId: "cadre.godot-play.editor", instanceId: "tab-1", machineId: "mac-1", sessionId: "session-1" };
let nonce = 0;
const request = (method: string, params: unknown = {}): PluginBridgeCallRequest => ({ type: "cadre-plugin-bridge.call", nonce: `test-${++nonce}`, ts: Date.now(), ...IDENTITY, method, params });
const deferred = <T,>() => { let resolve!: (value: T) => void; let reject!: (reason: Error) => void; const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };
const run = (state = "running", id = "run-1") => ({ id, state, projectId: "." });
const reply = (state = "running", id = "run-1") => ({ ok: true, value: { run: run(state, id), logs: [], cursor: 0 } });

function shown(element: HTMLElement, rect: { x: number; y: number; width: number; height: number }) {
  const value = { ...rect, top: rect.y, left: rect.x, right: rect.x + rect.width, bottom: rect.y + rect.height, toJSON: () => rect } as DOMRect;
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue(value);
  vi.spyOn(element, "getClientRects").mockReturnValue([value] as unknown as DOMRectList);
}

function setup(options: { chooseGodotDirectory?: PluginHostRuntime["chooseGodotDirectory"]; local?: boolean; write?: boolean; native?: Partial<GodotNativeApi>; identity?: PluginBridgeIdentity; canWrite?: (...scope: [string, string?, string?, string?]) => boolean } = {}) {
  const identity: PluginBridgeIdentity = options.identity ?? IDENTITY;
  const errors = new Set<(event: { runId: string; message: string }) => void>();
  const native: GodotNativeApi = { supported: () => true, attach: vi.fn(async () => {}), viewport: vi.fn(async () => {}), detach: vi.fn(async () => {}),
    onError: vi.fn(async listener => { errors.add(listener); return () => { errors.delete(listener); }; }), ...options.native };
  const call = vi.fn(async (_identity: PluginIdentity, method: string, _params: unknown) => method === "run.start" ? reply("starting") : method === "run.stop" ? reply("stopped") : reply());
  setPluginHostRuntime({ chooseGodotDirectory: options.chooseGodotDirectory, canWrite: options.canWrite ?? (() => options.write !== false), call, upload: async () => null, download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  const pane = document.createElement("div"), iframe = document.createElement("iframe");
  pane.append(iframe); document.body.append(pane);
  shown(pane, { x: 100, y: 50, width: 600, height: 500 });
  shown(iframe, { x: 100, y: 50, width: 600, height: 500 });
  const frame = registerGodotPlayFrame(iframe, pane, identity)!;
  registerGodotPlayBridge({ isLocal: () => options.local !== false, workspaceFor: identity => identity.workspacePath ?? "/games/session", native });
  const session = new PluginBridgeSession(identity, () => options.canWrite?.(identity.machineId!, identity.sessionId, identity.workspacePath, identity.contextId) ?? options.write !== false);
  frame.setHint({ x: 0, y: 100, width: 600, height: 350, visible: true });
  return { native, frame, iframe, pane, session, call, errors };
}

afterEach(() => { resetGodotPlayFrames(); resetPluginBridgeMethods(); resetPluginHostRuntime(); document.body.replaceChildren(); vi.restoreAllMocks(); });

describe("Godot Play bridge and native ownership", () => {
  it("uses only the trusted directory picker, rejects supplied paths and aborts on tab teardown", async () => {
    const chooseGodotDirectory = vi.fn((_identity, signal: AbortSignal) => new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })));
    const { session, call } = setup({ chooseGodotDirectory });
    expect((await session.handle(request("host.chooseDirectory", { path: "/forged" })))?.type).toBe("cadre-plugin-bridge.error");
    expect(chooseGodotDirectory).not.toHaveBeenCalled();
    const pending = session.handle(request("host.chooseDirectory"));
    await vi.waitFor(() => expect(chooseGodotDirectory).toHaveBeenCalledOnce());
    expect(chooseGodotDirectory.mock.calls[0]![0]).toEqual(IDENTITY);
    const signal = chooseGodotDirectory.mock.calls[0]![1];
    session.dispose();
    expect(signal.aborted).toBe(true);
    await pending;
    expect(call).not.toHaveBeenCalled();
  });

  it.each([{ local: false }, { write: false }])("refuses directory selection without local write access: %j", async options => {
    const chooseGodotDirectory = vi.fn(async () => {});
    const { session } = setup({ ...options, chooseGodotDirectory });
    await session.handle(request("host.chooseDirectory"));
    expect(chooseGodotDirectory).not.toHaveBeenCalled();
  });
  it("forwards the verified identity, attaches asynchronously, and only admits this run's viewport", async () => {
    const { session, native, call } = setup();
    const answer = await session.handle(request("run.start", { projectId: "." }));
    expect(answer?.type).toBe("cadre-plugin-bridge.result");
    expect(call).toHaveBeenCalledWith(IDENTITY, "run.start", { projectId: "." });
    await vi.waitFor(() => expect(native.attach).toHaveBeenCalledWith({ machineId: "mac-1", sessionId: "session-1", instanceId: "tab-1", runId: "run-1" }));
    const viewport = { x: -1_000, y: -1_000, width: 10_000, height: 10_000, visible: true };
    await session.handle(request("host.viewport", { runId: "run-1", viewport }));
    await vi.waitFor(() => expect(native.viewport).toHaveBeenCalledWith("run-1", { x: 100, y: 50, width: 600, height: 500, visible: true }));
    expect((await session.handle(request("host.viewport", { runId: "someone-else", viewport })))?.type).toBe("cadre-plugin-bridge.error");
    expect((await session.handle(request("run.poll", { runId: "someone-else", cursor: 0 })))?.type).toBe("cadre-plugin-bridge.error");
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("binds a project without a chat and forwards its full authorization scope", async () => {
    const identity = { ...IDENTITY, sessionId: undefined, workspacePath: "/games/forest", contextId: "local" };
    const canWrite = vi.fn((machine: string, session?: string, workspace?: string, context?: string) =>
      machine === "mac-1" && session === undefined && workspace === "/games/forest" && context === "local");
    const { session, native, call, frame } = setup({ identity, canWrite });
    await session.handle({ ...request("run.start", { projectId: "." }), ...identity });
    await vi.waitFor(() => expect(native.attach).toHaveBeenCalledWith({ machineId: "mac-1", workspacePath: "/games/forest", instanceId: "tab-1", runId: "run-1" }));
    expect(call).toHaveBeenCalledWith(identity, "run.start", { projectId: "." });
    expect(canWrite).toHaveBeenCalledWith("mac-1", undefined, "/games/forest", "local");
    expect(frame.failure).toBeUndefined();
  });

  it("does not resolve a native frame through another project or connection identity", () => {
    const identity = { ...IDENTITY, sessionId: undefined, workspacePath: "/games/forest", contextId: "local" };
    const { frame } = setup({ identity });
    expect(godotPlayFrame(identity)).toBe(frame);
    expect(godotPlayFrame({ ...identity, workspacePath: "/games/other" })).toBeUndefined();
    expect(godotPlayFrame({ ...identity, contextId: "relay-other" })).toBeUndefined();
  });

  it("stops a project start if permission disappears before native attach", async () => {
    const identity = { ...IDENTITY, sessionId: undefined, workspacePath: "/games/forest", contextId: "local" };
    let allowed = true;
    const listener = deferred<() => void>();
    const { session, native, call } = setup({ identity, canWrite: () => allowed, native: { onError: vi.fn(() => listener.promise) } });
    await session.handle({ ...request("run.start", { projectId: "." }), ...identity });
    allowed = false;
    listener.resolve(() => {});
    await vi.waitFor(() => expect(call).toHaveBeenLastCalledWith(identity, "run.stop", { runId: "run-1" }));
    expect(native.attach).not.toHaveBeenCalled();
  });

  it("does not forward frame-supplied scope, arbitrary native controls, or malformed bounds", async () => {
    const { session, call, native } = setup();
    for (const params of [{ projectId: ".", instanceId: "other" }, { projectId: ".", workspace: "/tmp" }, { projectId: ".", parentWindow: 123 }]) {
      expect((await session.handle(request("run.start", params)))?.type).toBe("cadre-plugin-bridge.error");
    }
    expect((await session.handle(request("run.attach", { runId: "r" })))?.type).toBe("cadre-plugin-bridge.error");
    expect((await session.handle(request("directory.resolve", { path: "/outside" })))?.type).toBe("cadre-plugin-bridge.error");
    expect((await session.handle(request("host.viewport", { viewport: { x: 0, y: 0, width: -1, height: 50, visible: true } })))?.type).toBe("cadre-plugin-bridge.error");
    expect(call).not.toHaveBeenCalled(); expect(native.attach).not.toHaveBeenCalled();
  });

  it("refuses remote and read-only starts before reaching the daemon", async () => {
    const remote = setup({ local: false });
    const answer = await remote.session.handle(request("run.start", { projectId: "." }));
    expect(answer).toMatchObject({ result: { ok: false, error: { code: "LOCAL_DESKTOP_REQUIRED" } } });
    expect(remote.call).not.toHaveBeenCalled();
    remote.frame.dispose();
    const readonly = setup({ write: false });
    expect((await readonly.session.handle(request("run.start", { projectId: "." })))?.type).toBe("cadre-plugin-bridge.error");
    expect(readonly.call).not.toHaveBeenCalled();
  });

  it("stops a start answered after the bridge was revoked instead of creating a native window", async () => {
    const { session, call, native } = setup();
    const pending = deferred<ReturnType<typeof reply>>();
    call.mockImplementationOnce(() => pending.promise);
    const answer = session.handle(request("run.start", { projectId: "." }));
    session.dispose();
    pending.resolve(reply("starting"));
    expect(await answer).toBeUndefined();
    expect(native.attach).not.toHaveBeenCalled();
    expect(call).toHaveBeenLastCalledWith(IDENTITY, "run.stop", { runId: "run-1" });
  });

  it("detaches a native view created after its tab closed", async () => {
    const attaching = deferred<void>();
    const { session, native, frame, call } = setup({ native: { attach: vi.fn(() => attaching.promise) } });
    await session.handle(request("run.start", { projectId: "." }));
    await vi.waitFor(() => expect(native.attach).toHaveBeenCalled());
    frame.dispose();
    attaching.resolve();
    await vi.waitFor(() => expect(native.detach).toHaveBeenCalledTimes(2));
    expect(call).toHaveBeenLastCalledWith(IDENTITY, "run.stop", { runId: "run-1" });
    expect(native.viewport).not.toHaveBeenCalled();
  });

  it("stops on native failure and reports it in polling rather than claiming the game is visible", async () => {
    const { session, errors, call, native } = setup();
    await session.handle(request("run.start", { projectId: "." }));
    await vi.waitFor(() => expect(native.attach).toHaveBeenCalled());
    for (const listener of errors) listener({ runId: "run-1", message: "Native embedding disconnected" });
    expect(call).toHaveBeenLastCalledWith(IDENTITY, "run.stop", { runId: "run-1" });
    const answer = await session.handle(request("run.poll", { runId: "run-1", cursor: 0 }));
    expect(answer).toMatchObject({ result: { ok: true, value: { run: { id: "run-1", state: "failed", error: "Native embedding disconnected" } } } });
  });

  it("ignores a rejected viewport update from a previous run after its replacement starts", async () => {
    const oldViewport = deferred<void>();
    const { session, call, native, frame } = setup({ native: { viewport: vi.fn().mockImplementationOnce(() => oldViewport.promise).mockResolvedValue(undefined) } });
    await session.handle(request("run.start", { projectId: "." }));
    await vi.waitFor(() => expect(native.viewport).toHaveBeenCalledWith("run-1", expect.objectContaining({ visible: true })));
    await session.handle(request("run.stop", { runId: "run-1" }));
    call.mockResolvedValueOnce(reply("starting", "run-2"));
    await session.handle(request("run.start", { projectId: "." }));
    await vi.waitFor(() => expect(native.attach).toHaveBeenCalledTimes(2));
    oldViewport.reject(new Error("Old viewport failed after restart"));
    await vi.waitFor(() => expect(native.viewport).toHaveBeenLastCalledWith("run-2", expect.objectContaining({ visible: true })));
    expect(frame.failure).toBeUndefined();
    expect(call.mock.calls.filter(([, method]) => method === "run.stop").map(([, , params]) => params)).toEqual([{ runId: "run-1" }]);
  });

  it("keeps an adjacent inline approval visible without hiding the game, but respects overlapping and modal prompts", async () => {
    const { session, native } = setup();
    const prompt = document.createElement("div");
    prompt.setAttribute("role", "alertdialog");
    shown(prompt, { x: 0, y: 150, width: 80, height: 60 });
    document.body.append(prompt);
    await session.handle(request("run.start", { projectId: "." }));
    const visible = (value: boolean) => vi.waitFor(() => expect(native.viewport).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ visible: value })));
    await visible(true);

    // An inline prompt can still cover the native surface after a layout change.
    shown(prompt, { x: 120, y: 150, width: 80, height: 60 });
    prompt.style.left = "120px";
    await visible(false);
    shown(prompt, { x: 0, y: 150, width: 80, height: 60 });
    prompt.style.left = "0px";
    await visible(true);

    // Modal prompts suppress the game even when their panel is beside it.
    prompt.setAttribute("aria-modal", "true");
    await visible(false);
    prompt.setAttribute("role", "status");
    await visible(true);
    prompt.setAttribute("role", "alertdialog");
    await visible(false);
    prompt.removeAttribute("aria-modal");
    await visible(true);
  });

  it("hides for a host menu, editor tab change, and role revocation; then releases the run on teardown", async () => {
    const { session, frame, native, call } = setup();
    await session.handle(request("run.start", { projectId: "." }));
    await vi.waitFor(() => expect(native.viewport).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ visible: true })));
    const menu = document.createElement("div"); menu.setAttribute("role", "menu"); document.body.append(menu); shown(menu, { x: 120, y: 100, width: 130, height: 200 });
    await vi.waitFor(() => expect(native.viewport).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ visible: false })));
    expect(godotOverlayVisible(document, frame.iframe.getBoundingClientRect())).toBe(true);
    menu.remove();
    await vi.waitFor(() => expect(native.viewport).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ visible: true })));
    frame.setVisible(false);
    await vi.waitFor(() => expect(native.viewport).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ visible: false })));
    frame.setVisible(true);
    await vi.waitFor(() => expect(native.viewport).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ visible: true })));
    session.dispose();
    expect(call).toHaveBeenLastCalledWith(IDENTITY, "run.stop", { runId: "run-1" });
    expect(native.detach).toHaveBeenCalledWith("run-1");
  });
});

describe("native viewport geometry", () => {
  it("hides for native dialog elements even when their alertdialog role has no aria-modal attribute", () => {
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    dialog.setAttribute("role", "alertdialog");
    document.body.append(dialog);
    shown(dialog, { x: 0, y: 0, width: 80, height: 60 });
    expect(godotOverlayVisible(document, { x: 100, y: 150, width: 600, height: 350 })).toBe(true);
  });
  it("clips offscreen and panel-overflow coordinates", () => {
    expect(godotNativeRect({ x: 0, y: 0, width: 800, height: 600, visible: true },
      { x: -20, y: 30, width: 800, height: 600 }, { x: 0, y: 50, width: 500, height: 400 },
      { x: 0, y: 0, width: 1000, height: 800 }, { width: 800, height: 600 }))
      .toEqual({ x: 0, y: 50, width: 500, height: 400, visible: true });
  });
  it("translates iframe CSS scaling and never emits a visible zero-sized area", () => {
    const iframe = { x: 100, y: 50, width: 400, height: 300 }, viewport = { x: 0, y: 0, width: 1000, height: 800 };
    expect(godotNativeRect({ x: 20, y: 100, width: 700, height: 400, visible: true }, iframe, iframe, viewport, { width: 800, height: 600 }))
      .toEqual({ x: 110, y: 100, width: 350, height: 200, visible: true });
    expect(godotNativeRect({ x: 900, y: 100, width: 100, height: 50, visible: true }, iframe, iframe, viewport, { width: 800, height: 600 }).visible).toBe(false);
  });
});
