/**
 * **What the app asks of the bundled plugins, and nothing more** (#740).
 *
 * `plugins/` is a private submodule, so a checkout without it must still build and run. Every place
 * the app reaches plugin code (a manifest, a plugin's contract, a bridge written against one) goes
 * through `#bundled-plugins/<module>`, which resolves to `bundled/<module>.ts` when `plugins/` is
 * checked out and to `bundled/<module>.none.ts` when it is not: Vite's alias in `vite.config.ts`,
 * and the `paths` of the tsconfig `scripts/tsc.mjs` writes for a checkout without plugins.
 *
 * Both halves are typed against this file, so the two cannot drift apart without one of the two
 * typechecks failing. This file itself imports nothing from `plugins/`.
 */
import type { PluginManifestMsg, PromptEnhanceResultMsg, ProjectInspectionMsg } from "@cadre/protocol";
import type { JSX } from "react";
import type { StoreApi } from "zustand/vanilla";
import type { Controller } from "../../store/controller.js";
import type { SessionState } from "../../store/store.js";
import type { PluginBridgeIdentity, PluginMachineBridgeIdentity } from "../../workbench/pluginBridge.js";
import type { PromptEnhancementSnapshot } from "../../store/context.js";
import type { PluginHostDeps, PluginWorkspaceOf, PluginWriteState } from "../hostInstall.js";

/** `#bundled-plugins/manifests`: the manifests this build ships packages for. */
export type BundledManifests = readonly PluginManifestMsg[];

/** A host-managed native view kept beside a plugin frame (Godot Play's). */
export interface BundledNativeFrame {
  setVisible(visible: boolean): void;
  dispose(): void;
}

/** `#bundled-plugins/nativeFrame`: the native view a frame needs, or `undefined` for one that needs none. */
export type RegisterBundledNativeFrame = (iframe: HTMLIFrameElement, pane: HTMLElement, identity: PluginBridgeIdentity) => BundledNativeFrame | undefined;

/** What the bundled plugins' bridges are registered with. */
export interface BundledBridgeDeps {
  store: { getState(): PluginWriteState; subscribe?(listener: () => void): () => void };
  fileSystemFor: PluginHostDeps["fileSystemFor"];
  pluginWorkspace: PluginWorkspaceOf;
  makeDir?: PluginHostDeps["makeDir"];
  writeFile?: PluginHostDeps["writeFile"];
  ideas?: GameIdeasSupport;
  library?: GameLibrarySupport;
  build?: GameBuildSupport;
  catalogue?: GameCatalogueSupport;
}

/** Host decisions for a projectless idea; the plugin never supplies a credential or destination. */
export interface GameIdeasSupport {
  scope(identity: PluginMachineBridgeIdentity): string;
  current(identity: PluginMachineBridgeIdentity): boolean;
  watch(listener: () => void): () => void;
  readSettings(machineId: string): Promise<PromptEnhancementSnapshot>;
  complete(machineId: string, draft: string, options: { signal: AbortSignal; purpose: "idea"; expectedSettingsVersion: string }): Promise<PromptEnhanceResultMsg>;
  chooseParent(identity: PluginMachineBridgeIdentity, signal: AbortSignal): Promise<string | undefined>;
  createDirectory(machineId: string, path: string, signal: AbortSignal): Promise<void>;
  makeDirectory(machineId: string, path: string, signal: AbortSignal): Promise<void>;
  writeFile(machineId: string, path: string, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
  draftAvailable(machineId: string): boolean;
  openDraft(identity: PluginMachineBridgeIdentity, path: string, prompt: string, signal: AbortSignal, beforeCommit?: () => Promise<void>): Promise<void>;
}

/** Narrow host decisions for the build library. Custom skill content is frozen per prepared run. */
export interface GameBuildSupport extends Pick<GameIdeasSupport, "scope" | "current" | "watch" | "draftAvailable" | "openDraft"> {
  /** Fixed read-only local native execution service; no owner controls or arbitrary routing. */
  observeNative?(identity: PluginMachineBridgeIdentity, project: string, selectedRunId?: string): Promise<unknown>;
  /** Actual session/child/held-turn/repository observations only. Absent on older hosts. */
  observe?(identity: PluginMachineBridgeIdentity, project: string, selectedSessionId?: string): Promise<unknown>;
  chooseProject(identity: PluginMachineBridgeIdentity, signal: AbortSignal): Promise<string | undefined>;
  packaged(identity: PluginMachineBridgeIdentity): Promise<{ pluginId: string; pluginName: string; version: string; name: string; enabled: boolean; available: boolean }[]>;
  readPackaged(identity: PluginMachineBridgeIdentity, pluginId: string, name: string): Promise<string>;
  togglePackaged(identity: PluginMachineBridgeIdentity, pluginId: string, name: string, enabled: boolean): Promise<void>;
}

export interface GameLibrarySupport extends Pick<GameIdeasSupport, "scope" | "current" | "watch" | "createDirectory" | "draftAvailable"> {
  chooseFolder(identity: PluginMachineBridgeIdentity, signal: AbortSignal, initialPath?: string): Promise<string | undefined>;
  inspect(machineId: string, path: string): Promise<ProjectInspectionMsg>;
  writeExclusive(machineId: string, path: string, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
  openReviewedDraft(identity: PluginMachineBridgeIdentity, path: string, registrationRoot: string, prompt: string, signal: AbortSignal): Promise<void>;
}

export interface GameCatalogueSupport {
 providerReady?(identity:PluginMachineBridgeIdentity,pluginId:string,contributionId:string):boolean;
 shelves?: import("../toolboxShelvesBridge.js").ToolboxShelvesSupport;
 services?(identity: PluginMachineBridgeIdentity): {id:string;title:string;description:string;target?:string;status:string;message:string}[];
 scope(identity: PluginMachineBridgeIdentity): string;
 current(identity: PluginMachineBridgeIdentity): boolean;
 prepare(identity: PluginMachineBridgeIdentity, text: string): boolean;
 open(identity: PluginMachineBridgeIdentity, target: import("../gameCatalogueBridge.js").CatalogueTarget, game: string, signal: AbortSignal, expectedGameId?: string): Promise<boolean>;
}

/** The host callbacks only bundled plugins call, built from the boot path's store and controller. */
export type BundledPluginRuntime = Pick<PluginHostDeps, "openBuildProofPlayer" | "chooseGodotDirectory" | "chooseSyncFolder" | "helpProjectRoots" | "openHelpProject" | "openHelpLobby" | "ideas" | "build" | "library" | "catalogue">;

/** `#bundled-plugins/host`. */
export interface BundledPluginHost {
  /** Every bundled plugin's bridge, against the one seam; returns the disposer. */
  registerBundledBridges(deps: BundledBridgeDeps): () => void;
  bundledPluginRuntime(boot: { store: StoreApi<SessionState>; controller: Controller }): BundledPluginRuntime;
  /** The widget bridges the widget layer registers for as long as it lives. */
  registerBundledWidgetBridges(store: StoreApi<SessionState>): () => void;
  /** Notices a bundled plugin raises above the workbench. */
  BundledPluginNotices(): JSX.Element | null;
}
