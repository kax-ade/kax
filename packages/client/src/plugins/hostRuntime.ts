/**
 * The one seam between a sandboxed plugin frame and the rest of the app.
 *
 * # Why this exists as an injected slot rather than an import
 *
 * `services.ts`'s header states the rule the whole `workbench/` tree obeys: nothing under it ever
 * imports the zustand store. A plugin bridge method needs a handful of things that only the store
 * and the browser can answer -- may this viewer write here *right now*, put a
 * `plugin.call` on the wire, carry bulk bytes, hand a file to the browser's downloads, and send a
 * human turn into a session -- so the alternative to a slot is
 * `workbench/pluginBridge.ts` importing `store/controller.js`, which is the import cycle
 * (`main.tsx` -> workbench -> store -> workbench) that rule exists to prevent.
 *
 * So this is the same shape `setWorkbenchFileSystems` and `setWorkspaceSource` already use: a
 * module-level slot, written once at boot by `main.tsx` (which may import anything), read through
 * on every call by code that may not. Deliberately **narrow**: a fixed list of functions and no
 * objects. A
 * seam that handed out the `Engine`, the `MultiMachineTransport` or the store would put every one
 * of them one property access away from a plugin's own dispatch path, and the point of the
 * sandbox is that a plugin's code can reach exactly what is listed here and nothing else.
 *
 * # What is deliberately not on it
 *
 * No credentials, no filesystem, no paths, no transport handle, and no way to read a remote
 * error's own text. A plugin frame's whole vocabulary is: call a method, stage some bytes, get a
 * file handed to the browser's downloads. Everything else it might want is either the
 * daemon's business (which is what `plugin.call` is for) or somebody else's secret.
 *
 * There is deliberately **no object-URL pair** here any more. The host used to mint a preview's
 * `blob:` URL and hand the frame the string, and the browser refuses to load it: a URL belongs to
 * the origin that created it, and the frame is sandboxed to an opaque one. Preview bytes now travel
 * back over the bridge's own binary result (`workbench/pluginBridge.ts`) and the frame creates the
 * URL itself, so `URL.createObjectURL` is no longer a capability this seam needs to expose.
 */

import type { DownloadTokenMsg } from "./assetStudioContract.js";
import type { AssetStudioDownloadResult, AssetStudioUploadRequest } from "./assetStudioTransfers.js";
import type { PluginIdentity } from "./pluginClient.js";
import type { PluginAnchors } from "@cadre/protocol";
import type { PluginBridgeCallRequest, PluginBridgeMethodRegistration } from "../workbench/pluginBridge.js";

/**
 * What the host knows about a tab's anchors, for `pluginRestore.ts`'s state machine. `unknown` is
 * "the store does not hold it" -- for a session, indistinguishable at startup from "not listed yet".
 */
export interface PluginAnchorState {
  machine: "none" | "unknown" | "offline" | "online";
  session: "none" | "unknown" | "present" | "ended";
}

/**
 * Everything a plugin bridge method may reach. Implemented once, in `main.tsx`, over the live
 * store, the live controller, the one `PluginClient` and the one `AssetStudioTransfers`.
 */
export interface PluginHostRuntime {
  /** Opaque local viewer/project/session identity for fixed native build proof actions. */
  buildProofScope?(identity: PluginIdentity, registeredProjectRoot?: string): string | undefined;
  openBuildProofPlayer?(identity: PluginIdentity, target: { workspacePath: string; sessionId: string | null; nonce: string }): Promise<void>;
  chooseGodotDirectory?(identity: PluginIdentity, signal: AbortSignal): Promise<void>;
  chooseSyncFolder?(identity: PluginIdentity, flow: "upload" | "download", environment: string | undefined, signal: AbortSignal): Promise<void>;
  helpProjectRoots?(identity: PluginIdentity): string[];
  openHelpProject?(identity: PluginIdentity, path: string, environment?: string): Promise<void>;
  openHelpLobby?(identity: PluginIdentity, environment?: string): Promise<void>;
  /**
   * **May this viewer mutate this session, as of this instant?**
   *
   * Read on every mutating call rather than captured when a tab opened, which is the whole reason
   * it is a function on the seam instead of a boolean on a pane: a role change arrives as a
   * `presence` event, and a tab restored from a persisted layout has no role at all until one does.
   * See `pluginBridge.ts`'s `PluginBridgeSession` for where it is consulted.
   */
  currentContextId?(): string;
  canWrite(machineId: string | undefined, sessionId?: string, workspacePath?: string, contextId?: string): boolean;
  /** One `plugin.call`, bound to exactly the identity the bridge validated. Resolves the result. */
  call(identity: PluginIdentity, method: string, params?: unknown): Promise<unknown>;
  /** Bulk bytes out, over the binary frame path. Resolves with the `plugin.result` payload. */
  stage?(identity: PluginIdentity, bytes: Uint8Array, signal?: AbortSignal): Promise<string>;
  upload(identity: PluginIdentity, request: AssetStudioUploadRequest, bytes: Uint8Array): Promise<unknown>;
  /** Bulk bytes in, over the binary frame path, validated against the token that authorized them. */
  download(identity: PluginIdentity, token: DownloadTokenMsg): Promise<AssetStudioDownloadResult>;
  /** Type `text` into the session this identity is bound to. `false` when there is no session to type into. */
  sendInput(identity: PluginIdentity, text: string, signal?: AbortSignal): boolean | Promise<boolean>;
  /** Stage a PNG on this exact session's machine before sending its path with the prompt. */
  sendImage?(identity: PluginIdentity, text: string, image: { fileName: string; bytes: Uint8Array }, signal?: AbortSignal): Promise<boolean>;
  /** Whether a tab's machine and chat are here, for a pane deciding between a frame and a placeholder. */
  anchorState?(anchors: PluginAnchors & { contextId?: string }): PluginAnchorState;
  /** The app-wide installed set's answer for one plugin (spec §3). Absent seam: read as installed. */
  isPluginInstalled?(pluginId: string): boolean;
  /**
   * **Whether every plugin confirmation is suppressed for this person right now.**
   *
   * A function, read live on every gated action, for `canWrite`'s reason: it is a person's standing
   * choice and it can change between two calls. Absent reads as `false` -- the safe direction, since
   * a missing seam must not be the thing that removes a gate.
   */
  pluginConfirmationsOff?(): boolean;
  /**
   * The host's own `plugin.data.*` family, for a pane to hand to the bridge.
   *
   * On the seam rather than imported by `workbench/pluginPane.tsx`, because the family needs the
   * controller's live readers and those are wired at boot exactly as `canWrite` is. Absent refuses
   * every member of the family by name, which is the right direction for a host that cannot serve it.
   */
  dataRegistration?(request: PluginBridgeCallRequest): PluginBridgeMethodRegistration | undefined;
  /**
   * The host's own `open` family: what a frame asks the host to open on its behalf.
   *
   * A separate member from {@link dataRegistration} rather than folded into it, because the two
   * answer different questions and sit at different arms of the dispatch — this one must be
   * consulted **before** the service forward, which is what stops a plugin's own `service` from
   * answering a name the host owns. See `plugins/pluginBridgeOpen.ts`.
   *
   * Absent refuses every member of the family by name, which is the right direction for a host that
   * cannot serve it.
   */
  openRegistration?(request: PluginBridgeCallRequest): PluginBridgeMethodRegistration | undefined;
  /** Fires when anything that could change an `anchorState` answer changed; listeners re-read. */
  onAnchorStateChanged?(listener: () => void): () => void;
}

let runtime: PluginHostRuntime | undefined;

/**
 * Install the seam. Called once at boot by `main.tsx`; the scenarios install their own, and a test
 * installs a fake. Returns a disposer that removes *this* runtime and leaves a later one alone,
 * so a teardown running out of order cannot un-install somebody else's.
 */
export function setPluginHostRuntime(next: PluginHostRuntime): () => void {
  runtime = next;
  return () => {
    if (runtime === next) runtime = undefined;
  };
}

/**
 * The installed seam, or `undefined` before boot has installed one.
 *
 * `undefined` is a real state, not a defensive check: a scenario, a unit test and the very first
 * frames of a cold boot all run with no runtime, and a plugin method that finds none must refuse
 * rather than invent an answer. See {@link requirePluginHostRuntime}.
 */
export function pluginHostRuntime(): PluginHostRuntime | undefined {
  return runtime;
}

/**
 * The one message a caller with no runtime reports. Never reaches a frame verbatim -- the bridge
 * collapses every handler failure to `PLUGIN_BRIDGE_GENERIC_FAILURE` -- but it is what a test and
 * a console reader see, so it says which of the two things is missing.
 */
export const PLUGIN_HOST_RUNTIME_MISSING = "no plugin host runtime is installed";

/** {@link pluginHostRuntime}, for a caller that cannot proceed without one. Throws otherwise. */
export function requirePluginHostRuntime(): PluginHostRuntime {
  if (!runtime) throw new Error(PLUGIN_HOST_RUNTIME_MISSING);
  return runtime;
}

/** Test hook: forget whatever is installed, so one case cannot leak into the next. */
export function resetPluginHostRuntime(): void {
  runtime = undefined;
}
