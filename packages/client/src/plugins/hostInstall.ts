/**
 * The production {@link PluginHostRuntime}: what `main.tsx` installs into the seam at boot.
 */

import type { DownloadTokenMsg } from "./assetStudioContract.js";
import type { Engine } from "../engine/engine.js";
import type { FileSystem } from "../fs/types.js";
import { selectViewerUserId } from "../store/context.js";
import type { SessionState } from "../store/store.js";
import { registerAssetStudioBridge } from "./assetStudioBridge.js";
import { registerAssetViewerBridge } from "./assetViewerBridge.js";
import { registerGodotUiDesignBridge } from "./godotUiDesignBridge.js";
import {
  AssetStudioTransfers,
  type AssetStudioDownloadResult,
  type AssetStudioUploadRequest,
} from "./assetStudioTransfers.js";
import { setPluginHostRuntime, type PluginHostRuntime } from "./hostRuntime.js";
import { PluginClient, type PluginIdentity } from "./pluginClient.js";

/**
 * The slice of the store {@link pluginSessionWritable} reads, and the whole of it.
 *
 * A `Pick` of the real `SessionState` rather than a shape of this file's own: the fields are the
 * ones `selectViewerUserId` already requires plus the presence roster, and re-declaring them here
 * would be a second opinion about their types the moment either changes.
 */
export type PluginWriteState = Pick<
  SessionState,
  "active" | "contexts" | "servers" | "userId" | "presence" | "sessions"
>;

/** The absolute workspace owned by this exact machine/session pair, if it is still live. */
export function pluginSessionWorkspace(
  state: PluginWriteState,
  machineId: string,
  sessionId: string,
): string | undefined {
  const session = state.sessions.get(sessionId);
  if (session?.machineId !== machineId || session.cwd.trim().length === 0) return undefined;
  return session.cwd;
}

/**
 * **May this viewer mutate this session, as of this state?**
 *
 * The same rule the conversation beside the pane applies to itself (`SessionPanel`'s `isObserver`,
 * `useIsSessionObserver` for the Done button): refused only when the session's presence roster
 * names this viewer **as an observer**. No roster yet, or a roster without this viewer's row, reads
 * as collaborator -- exactly as it does for the composer, so the pane never refuses what the chat
 * next to it allows. This is a courtesy check for a clear message, not the gate: the daemon
 * resolves the requester's real share role on every call (`asset_studio/authz.rs`) and answers a
 * read-only role with its own refusal, so guessing open here costs nothing but a round trip, while
 * guessing closed -- as an earlier version did whenever the roster had not arrived over a relay --
 * showed the machine's own owner "this machine is read-only for you".
 */
export function pluginSessionWritable(state: PluginWriteState, sessionId: string): boolean {
  const viewerId = selectViewerUserId(state);
  const row = state.presence.get(sessionId)?.find((viewer) => viewer.userId === viewerId);
  return (row?.role ?? "collaborator") !== "observer";
}

/**
 * How long a forwarded plugin call waits for the daemon's answer.
 *
 * Three deadlines sit on one Asset Studio call, and they only work if they nest. The daemon gives
 * the service 120 s (`supervisor.rs::REQUEST_TIMEOUT_MS`) and then answers with its own, specific
 * refusal; the frame waits 130 s (`browser.tsx::CALL_TIMEOUT_MS`, "slightly above the daemon's own
 * ... so its answer wins the race"). This one sits between them: above the daemon's, so the answer
 * the user sees is the daemon's rather than a generic timeout for work that then completes anyway --
 * an export encoding a large sheet, an `importPath` of a big image, and everything queued behind
 * either on the daemon's one service lock -- and below the frame's, so the frame still hears from
 * the host rather than from its own clock. `PluginClient`'s 30 s default is for a call that has no
 * service behind it; a call that does gets this.
 */
export const PLUGIN_HOST_CALL_TIMEOUT_MS = 125_000;

/** What {@link installPluginHost} needs from the boot path, and nothing more. */
export interface PluginHostDeps {
  engine: Engine;
  /**
   * Read through on every `canWrite` and never captured, which is why this is the store itself
   * rather than a state. Narrowed to `getState` and to {@link PluginWriteState}: the real
   * `StoreApi<SessionState>` satisfies it, and nothing here may write to the store or subscribe.
   */
  store: { getState(): PluginWriteState };
  /** The controller's own `sendInput`: what `host.sendAgent` types into the session. */
  sendInput(sessionId: string, text: string): void;
  /**
   * The filesystem seam for a machine -- the same factory `services.setWorkbenchFileSystems` gets,
   * so Asset Viewer 3D reads a model through the seam the Explorer reads through. Read on every
   * call: a machine's seam exists only once its connection does.
   */
  fileSystemFor(machineId: string): FileSystem | undefined;
}

/** The live objects an installed host owns, handed back so a test can assert against them. */
export interface InstalledPluginHost {
  readonly client: PluginClient;
  readonly transfers: AssetStudioTransfers;
  readonly runtime: PluginHostRuntime;
  /**
   * Un-install the seam, unregister every plugin's methods and dispose both clients.
   *
   * In that order, and the order is the point: the seam goes first, so a bridge call that races the
   * teardown finds no runtime and refuses, rather than reaching a disposed client and being told
   * about it. Idempotent.
   */
  dispose(): void;
}

/**
 * Build the production runtime, install it, and register Asset Studio's and Godot Design's methods
 * against the bridge.
 *
 * Exactly one of everything, per the module header. Every delegation below is a forward with the
 * validated identity attached and nothing else added: the bridge decided *whether* the call happens
 * and `assetStudioBridge.ts` decided *what* it means, so a second opinion here would be a third
 * place for the three to drift apart.
 */
export function installPluginHost({ engine, store, sendInput, fileSystemFor }: PluginHostDeps): InstalledPluginHost {
  const client = new PluginClient(engine);
  const transfers = new AssetStudioTransfers(
    engine,
    client,
    (identity) => identity.sessionId === undefined
      ? undefined
      : pluginSessionWorkspace(store.getState(), identity.machineId, identity.sessionId),
  );

  const runtime: PluginHostRuntime = {
    // Read through to `store.getState()` on **every** call, never captured: that is the whole
    // reason `canWrite` is a function on the seam. A role change arrives as a `presence` event, and
    // a snapshot taken when a tab opened would go on answering with the role it opened under.
    canWrite(_machineId: string, sessionId: string): boolean {
      return pluginSessionWritable(store.getState(), sessionId);
    },
    async call(identity: PluginIdentity, method: string, params?: unknown): Promise<unknown> {
      return await client.call(identity, method, params, PLUGIN_HOST_CALL_TIMEOUT_MS);
    },
    async upload(identity: PluginIdentity, request: AssetStudioUploadRequest, bytes: Uint8Array): Promise<unknown> {
      return await transfers.upload(identity, request, bytes);
    },
    async download(identity: PluginIdentity, token: DownloadTokenMsg): Promise<AssetStudioDownloadResult> {
      return await transfers.download(identity, token);
    },
    sendInput(identity: PluginIdentity, text: string): boolean {
      if (identity.sessionId === undefined) return false;
      sendInput(identity.sessionId, text);
      return true;
    },
  };

  const uninstall = setPluginHostRuntime(runtime);
  // Every bundled plugin registers against the one seam: their bridges are keyed by
  // (plugin, contribution, method), so none can answer for another.
  const unregisterStudio = registerAssetStudioBridge();
  const unregisterGodot = registerGodotUiDesignBridge();
  const unregisterViewer = registerAssetViewerBridge({
    workspaceFor: (machineId, sessionId) => pluginSessionWorkspace(store.getState(), machineId, sessionId),
    fileSystemFor,
  });
  const unregister = () => {
    unregisterStudio();
    unregisterGodot();
    unregisterViewer();
  };
  let disposed = false;

  return {
    client,
    transfers,
    runtime,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      uninstall();
      unregister();
      // `transfers` before `client`: disposing the transfers fails its open transfers *through* the
      // calls they were opened under, and those calls are the client's. The other order would fail
      // them twice, and the second failure would be the one a caller saw.
      transfers.dispose();
      client.dispose();
    },
  };
}
