import { GODOT_PLAY_EDITOR_CONTRIBUTION, GODOT_PLAY_PLUGIN_ID, type GodotPlayViewport } from "@cadre/godot-play-plugin/contract";
import { samePluginScope } from "../workbench/pluginContext.js";
import type { PluginBridgeIdentity } from "../workbench/pluginBridge.js";

export type GodotNativeIdentity = Pick<PluginBridgeIdentity, "machineId" | "sessionId" | "workspacePath" | "instanceId"> & { runId: string };
export interface GodotNativeApi {
  supported(): boolean;
  attach(identity: GodotNativeIdentity): Promise<void>;
  viewport(runId: string, rect: GodotPlayViewport): Promise<void>;
  detach(runId: string): Promise<void>;
  onError(listener: (event: { runId: string; message: string }) => void): Promise<() => void>;
  /** Optional preview-only resource telemetry; Godot play does not expose this surface. */
  telemetry?(runId: string): Promise<unknown>;
}

export const tauriGodotNative: GodotNativeApi = {
  supported: () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window && /Mac/i.test(navigator.platform),
  async attach(identity) { const { invoke } = await import("@tauri-apps/api/core"); await invoke("godot_play_attach", { identity }); },
  async viewport(runId, rect) { const { invoke } = await import("@tauri-apps/api/core"); await invoke("godot_play_viewport", { runId, rect }); },
  async detach(runId) { const { invoke } = await import("@tauri-apps/api/core"); await invoke("godot_play_detach", { runId }); },
  async onError(listener) {
    const { listen } = await import("@tauri-apps/api/event");
    return listen<{ runId: string; message: string }>("godot-play:native-error", event => listener(event.payload));
  },
};

type Box = { x: number; y: number; width: number; height: number };
const HIDDEN: GodotPlayViewport = { x: 0, y: 0, width: 0, height: 0, visible: false };
const frames = new Map<string, GodotPlayFrame>();
const sameIdentity = (left: PluginBridgeIdentity, right: PluginBridgeIdentity) =>
  left.instanceId === right.instanceId && left.machineId === right.machineId && samePluginScope(left, right)
  && left.pluginId === right.pluginId && left.contributionId === right.contributionId;

function intersection(left: Box, right: Box): Box {
  const x = Math.max(left.x, right.x), y = Math.max(left.y, right.y);
  return { x, y, width: Math.max(0, Math.min(left.x + left.width, right.x + right.width) - x),
    height: Math.max(0, Math.min(left.y + left.height, right.y + right.height) - y) };
}

/** The frame can choose a subrectangle of itself, never a screen position or another pane. */
export function godotNativeRect(hint: GodotPlayViewport, iframe: Box, pane: Box, viewport: Box, frameSize: { width: number; height: number }): GodotPlayViewport {
  if (!hint.visible || frameSize.width <= 0 || frameSize.height <= 0) return { ...HIDDEN };
  const inside = intersection(hint, { x: 0, y: 0, ...frameSize });
  const scaleX = iframe.width / frameSize.width, scaleY = iframe.height / frameSize.height;
  const translated = { x: iframe.x + inside.x * scaleX, y: iframe.y + inside.y * scaleY, width: inside.width * scaleX, height: inside.height * scaleY };
  const rect = intersection(intersection(intersection(translated, iframe), pane), viewport);
  if (rect.width <= 0 || rect.height <= 0) return { ...HIDDEN };
  return { ...rect, visible: true };
}

function elementVisible(element: Element): boolean {
  if (!element.isConnected || !element.getClientRects().length) return false;
  for (let current: Element | null = element; current; current = current.parentElement) {
    const style = element.ownerDocument.defaultView!.getComputedStyle(current);
    if (style.display === "none" || style.visibility === "hidden" || current.hasAttribute("hidden") || current.getAttribute("aria-hidden") === "true") return false;
  }
  return true;
}

/** Native surfaces sit above the webview; inline approvals only occlude a surface they overlap. */
export function godotOverlayVisible(document: Document, surface: Box): boolean {
  return [...document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .monaco-menu-container, .quick-input-widget')].some(element => {
    if (!elementVisible(element)) return false;
    if (element.tagName === "DIALOG" || element.getAttribute("role") !== "alertdialog" || element.getAttribute("aria-modal") === "true") return true;
    const overlap = intersection(element.getBoundingClientRect(), surface);
    return overlap.width > 0 && overlap.height > 0;
  });
}

export class GodotPlayFrame {
  readonly identity: PluginBridgeIdentity;
  readonly iframe: HTMLIFrameElement;
  readonly pane: HTMLElement;
  runId?: string;
  failure?: string;
  disposed = false;
  revoked = false;
  private native?: GodotNativeApi;
  private stop?: (runId: string) => Promise<unknown>;
  private eligible: () => boolean = () => false;
  private hint: GodotPlayViewport = { ...HIDDEN };
  private editorVisible = true;
  private active = false;
  private attached = false;
  private generation = 0;
  private unlisten?: () => void;
  private animation?: number;
  private lastRect?: string;
  private updates: Promise<void> = Promise.resolve();
  private readonly resize: ResizeObserver;
  private readonly mutation: MutationObserver;
  private readonly win: Window & typeof globalThis;

  constructor(iframe: HTMLIFrameElement, pane: HTMLElement, identity: PluginBridgeIdentity, private readonly surfaceLabel = "Godot Play") {
    this.iframe = iframe; this.pane = pane; this.identity = identity;
    this.win = iframe.ownerDocument.defaultView!;
    this.resize = new this.win.ResizeObserver(this.schedule);
    this.resize.observe(iframe); this.resize.observe(pane);
    this.mutation = new this.win.MutationObserver(this.schedule);
    this.mutation.observe(iframe.ownerDocument.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "class", "hidden", "aria-hidden", "open", "data-state", "role", "aria-modal"] });
    this.win.addEventListener("resize", this.schedule);
    this.win.addEventListener("scroll", this.schedule, true);
    this.win.addEventListener("pagehide", this.stopAndDetach);
    iframe.ownerDocument.addEventListener("visibilitychange", this.schedule);
    iframe.ownerDocument.addEventListener("pointerdown", this.beforeHostInteraction, true);
    iframe.ownerDocument.addEventListener("keydown", this.beforeHostInteraction, true);
  }

  get nativeAttached(): boolean { return this.attached; }
  get nativeActive(): boolean { return this.active; }

  setVisible(visible: boolean): void {
    this.editorVisible = visible;
    if (!visible) this.hide();
    this.schedule();
  }

  setHint(hint: GodotPlayViewport): void { this.hint = hint; this.schedule(); }

  /** Claim the daemon-returned run before awaiting native creation or registering asynchronous work. */
  bind(runId: string, native: GodotNativeApi, eligible: () => boolean, stop: (runId: string) => Promise<unknown>): void {
    if (this.disposed || this.revoked) { void stop(runId).catch(() => undefined); return; }
    this.finish();
    this.runId = runId; this.native = native; this.eligible = eligible; this.stop = stop;
    this.failure = undefined; this.active = true; this.attached = false; this.lastRect = undefined;
    const generation = ++this.generation;
    void (async () => {
      try {
        const unlisten = await native.onError(event => {
          if (event.runId === runId && generation === this.generation && !this.disposed) this.fail(event.message);
        });
        if (this.disposed || generation !== this.generation) { unlisten(); return; }
        this.unlisten = unlisten;
        if (!eligible()) throw new Error(`本机连接或当前会话权限已变化，请重新打开 ${this.surfaceLabel}。`);
        await native.attach({ machineId: this.identity.machineId,
          ...(this.identity.workspacePath === undefined ? { sessionId: this.identity.sessionId } : { workspacePath: this.identity.workspacePath }),
          instanceId: this.identity.instanceId, runId });
        if (this.disposed || generation !== this.generation || !this.active) { await native.detach(runId); return; }
        this.attached = true;
        this.schedule();
      } catch (error) {
        if (!this.disposed && generation === this.generation) this.fail(error instanceof Error ? error.message : String(error));
      }
    })();
  }

  /** Retain ownership for final log reads, but remove the native surface after the game ends. */
  finish(): void {
    if (!this.active && !this.attached) return;
    this.active = false; this.attached = false; this.generation += 1;
    this.unlisten?.(); this.unlisten = undefined;
    if (this.runId && this.native) void this.native.detach(this.runId).catch(() => undefined);
  }

  fail(message: string): void {
    if (this.disposed || !this.active || !this.runId) return;
    this.failure = message.slice(0, 2_000);
    if (this.stop) void this.stop(this.runId).catch(() => undefined);
    this.finish();
  }

  readonly stopAndDetach = (): void => {
    if (this.active && this.runId && this.stop) void this.stop(this.runId).catch(() => undefined);
    this.finish();
  };

  readonly revoke = (): void => { this.revoked = true; this.stopAndDetach(); };

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopAndDetach();
    this.resize.disconnect(); this.mutation.disconnect();
    if (this.animation !== undefined) this.win.cancelAnimationFrame(this.animation);
    this.win.removeEventListener("resize", this.schedule);
    this.win.removeEventListener("scroll", this.schedule, true);
    this.win.removeEventListener("pagehide", this.stopAndDetach);
    this.iframe.ownerDocument.removeEventListener("visibilitychange", this.schedule);
    this.iframe.ownerDocument.removeEventListener("pointerdown", this.beforeHostInteraction, true);
    this.iframe.ownerDocument.removeEventListener("keydown", this.beforeHostInteraction, true);
    if (frames.get(this.identity.instanceId) === this) frames.delete(this.identity.instanceId);
  }

  private readonly beforeHostInteraction = (): void => { this.hide(); this.schedule(); };
  private hide(): void { this.applyRect({ ...HIDDEN }); }

  private readonly schedule = (): void => {
    if (this.disposed || this.animation !== undefined) return;
    this.animation = this.win.requestAnimationFrame(() => { this.animation = undefined; this.update(); });
  };

  private update(): void {
    if (this.disposed || !this.active || !this.attached) return;
    const document = this.iframe.ownerDocument;
    if (!this.editorVisible || !this.eligible() || document.visibilityState === "hidden" || !elementVisible(this.iframe)) { this.hide(); return; }
    const iframe = this.iframe.getBoundingClientRect();
    const rect = godotNativeRect(this.hint, iframe, this.pane.getBoundingClientRect(),
      { x: 0, y: 0, width: this.win.innerWidth, height: this.win.innerHeight },
      { width: this.iframe.clientWidth || iframe.width, height: this.iframe.clientHeight || iframe.height });
    this.applyRect(godotOverlayVisible(document, rect) ? { ...HIDDEN } : rect);
  }

  private applyRect(rect: GodotPlayViewport): void {
    if (!this.active || !this.attached || !this.native || !this.runId) return;
    const key = JSON.stringify(rect);
    if (key === this.lastRect) return;
    this.lastRect = key;
    const generation = this.generation, runId = this.runId, native = this.native;
    // Preserve hide/show ordering when a resize and a menu opening arrive in the same frame.
    this.updates = this.updates.then(async () => {
      if (this.disposed || generation !== this.generation) return;
      try { await native.viewport(runId, rect); }
      catch (error) {
        if (generation === this.generation && runId === this.runId) this.fail(error instanceof Error ? error.message : String(error));
      }
    });
  }
}

export function registerGodotPlayFrame(iframe: HTMLIFrameElement, pane: HTMLElement, identity: PluginBridgeIdentity): GodotPlayFrame | undefined {
  if (identity.pluginId !== GODOT_PLAY_PLUGIN_ID || identity.contributionId !== GODOT_PLAY_EDITOR_CONTRIBUTION) return undefined;
  frames.get(identity.instanceId)?.dispose();
  const frame = new GodotPlayFrame(iframe, pane, identity);
  frames.set(identity.instanceId, frame);
  return frame;
}

export function godotPlayFrame(identity: PluginBridgeIdentity): GodotPlayFrame | undefined {
  const frame = frames.get(identity.instanceId);
  return frame && sameIdentity(frame.identity, identity) && !frame.disposed && !frame.revoked ? frame : undefined;
}

export function resetGodotPlayFrames(): void { for (const frame of frames.values()) frame.dispose(); }
