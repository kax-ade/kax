import type { PluginBridgeIdentity } from "../workbench/pluginBridge.js";
import { samePluginScope } from "../workbench/pluginContext.js";
import { EvidenceNativeCalls } from "../evidence/nativeCalls.js";
import { GodotPlayFrame, type GodotNativeApi } from "./godotPlayNative.js";
import type { Run } from "@cadre/game-preview-plugin/contract";

export const GAME_PREVIEW_ID = "cadre.game-preview";
export const GAME_PREVIEW_EDITOR = "cadre.game-preview.editor";
export const gamePreviewNative: GodotNativeApi = {
  supported: () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window && /Mac/i.test(navigator.platform),
  async attach(identity) { const { invoke } = await import("@tauri-apps/api/core"); await invoke("game_preview_attach", { identity }); },
  async viewport(runId, viewport) { const { invoke } = await import("@tauri-apps/api/core"); await invoke("game_preview_viewport", { runId, viewport }); },
  async detach(runId) { const { invoke } = await import("@tauri-apps/api/core"); await invoke("game_preview_detach", { runId }); },
  async telemetry(runId) { const { invoke } = await import("@tauri-apps/api/core"); return invoke("game_preview_telemetry", { runId }); },
  async onError(listener) {
    const { listen } = await import("@tauri-apps/api/event");
    return listen<{runId: string; message: string}>("game-preview:native-error", event => listener(event.payload));
  },
};

/** Reuses the existing host clipping/occlusion controller, never a plugin URL. */
export class GamePreviewFrame extends GodotPlayFrame {
  readonly frameGeneration = crypto.randomUUID();
  nativeCalls = new EvidenceNativeCalls();
  captureBinding?: Readonly<{ runId: string; revision: string; directory: string; entry: string; startedAt: number }>;
  private readonly document: Document;
  private observed = true;
  private visibilityGeneration = 0;
  private starting?: symbol;
  constructor(iframe: HTMLIFrameElement, pane: HTMLElement, identity: PluginBridgeIdentity) {
    super(iframe, pane, identity, "Game Preview");
    this.document = iframe.ownerDocument;
    this.document.addEventListener("visibilitychange", this.visibility);
    this.document.defaultView!.addEventListener("pagehide", this.pageHidden);
  }
  override bind(runId: string, native: GodotNativeApi, eligible: () => boolean, stop: (runId: string) => Promise<unknown>): void {
    super.bind(runId, native, eligible, stop);
    this.nativeCalls = new EvidenceNativeCalls();
    this.captureBinding = undefined;
  }
  bindCaptured(run: Run, native: GodotNativeApi, eligible: () => boolean, stop: (runId: string) => Promise<unknown>): void {
    this.bind(run.id, native, eligible, stop);
    this.captureBinding = Object.freeze({runId: run.id, revision: run.capture.revision, directory: run.capture.directory, entry: run.capture.entry, startedAt: performance.now()});
  }
  override finish(): void {
    this.nativeCalls.invalidate();
    super.finish();
  }
  override setVisible(visible: boolean): void {
    this.observed = visible;
    if (!visible) this.pageHidden();
    super.setVisible(visible);
  }
  /** Returning to a tab cannot authorize a start requested before it was hidden. */
  startEligibility(): () => boolean {
    const generation = this.visibilityGeneration;
    return () => generation === this.visibilityGeneration && this.observed
      && this.document.visibilityState !== "hidden" && !this.disposed && !this.revoked;
  }
  /** Shared by ordinary starts and retained-receipt adoption on this exact native surface. */
  reserveStart(): { valid(): boolean; release(): void } | undefined {
    if (this.starting || this.nativeActive || this.nativeAttached || this.disposed || this.revoked) return undefined;
    const token = Symbol("game-preview-start");
    this.starting = token;
    return {
      valid: () => this.starting === token && !this.disposed && !this.revoked,
      release: () => { if (this.starting === token) this.starting = undefined; },
    };
  }
  private readonly pageHidden = (): void => {
    this.starting = undefined;
    this.visibilityGeneration += 1;
    this.stopAndDetach();
  };
  private readonly visibility = (): void => {
    if (this.document.visibilityState === "hidden") this.pageHidden();
  };
  override dispose(): void {
    this.starting = undefined;
    this.document.removeEventListener("visibilitychange", this.visibility);
    this.document.defaultView!.removeEventListener("pagehide", this.pageHidden);
    super.dispose();
    if (frames.get(this.identity.instanceId) === this) frames.delete(this.identity.instanceId);
  }
}
const frames = new Map<string, GamePreviewFrame>();
export function registerGamePreviewFrame(iframe: HTMLIFrameElement, pane: HTMLElement, identity: PluginBridgeIdentity): GamePreviewFrame | undefined {
  if (identity.pluginId !== GAME_PREVIEW_ID || identity.contributionId !== GAME_PREVIEW_EDITOR) return undefined;
  frames.get(identity.instanceId)?.dispose();
  const frame = new GamePreviewFrame(iframe, pane, identity);
  frames.set(identity.instanceId, frame);
  return frame;
}
export function gamePreviewFrame(identity: PluginBridgeIdentity): GamePreviewFrame | undefined {
  const frame = frames.get(identity.instanceId);
  return frame && !frame.disposed && !frame.revoked && frame.identity.machineId === identity.machineId
    && frame.identity.pluginId === identity.pluginId && frame.identity.contributionId === identity.contributionId
    && samePluginScope(frame.identity, identity) ? frame : undefined;
}
export function resetGamePreviewFrames(): void { for (const frame of frames.values()) frame.dispose(); }
