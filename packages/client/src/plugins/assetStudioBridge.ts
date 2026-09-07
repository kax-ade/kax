import { registerStudioWorkspaceBridge } from "./studioWorkspaceBridge.js";
/**
 * Asset Studio's host-side methods, registered against the generic plugin bridge.
 *
 * `workbench/pluginBridge.ts` is the transport and the policy -- identity, freshness, replay,
 * bounds, the write gate -- and knows no plugin. This file names the methods the studio's frame may
 * call, says which of them mutate, and routes each one at the runtime seam. Every wire verb is a
 * plain forward whose result (the daemon's `{ ok, value } | { ok, error }`) reaches the frame
 * verbatim; a transport failure throws and the bridge collapses it to one generic string.
 *
 * Three things are not wire verbs. `upload` consumes a blob the frame staged over the bridge and
 * puts it on the binary path. The `host.*` actions are capabilities only this page has and the
 * frame is deliberately not handed: `host.preview` redeems a download token and answers with the
 * bytes (a frame at an opaque origin cannot load a `blob:` URL this page mints), `host.close` closes
 * this exact editor tab, and `host.sendAgent` types text into the session the tab belongs to.
 *
 * The write table is an honest UI, not the enforcement: the daemon re-authorises every call.
 */

import {
  ASSET_STUDIO_EDITOR_CONTRIBUTION,
  ASSET_STUDIO_METHODS,
  ASSET_STUDIO_PLUGIN_ID,
  DownloadToken,
  WRITE_METHODS,
} from "./assetStudioContract.js";
import {
  PLUGIN_BRIDGE_MAX_BLOB_BYTES,
  pluginBridgeBinaryResult,
  registerMachinePluginBridgeMethod,
  type PluginBridgeBinaryResult,
  type PluginBridgeCallContext,
  type PluginMachineBridgeIdentity,
} from "../workbench/pluginBridge.js";
import { requestPluginInstanceClose } from "../workbench/pluginPane.js";
import { AssetStudioDownloadRefused } from "./assetStudioTransfers.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";
import type { PluginIdentity } from "./pluginClient.js";

export { WRITE_METHODS } from "./assetStudioContract.js";

export const HOST_PREVIEW = "host.preview";
export const HOST_CLOSE = "host.close";
export const HOST_SEND_AGENT = "host.sendAgent";

/** What the frame sends for `upload`: the header fields, and the id of the blob it already staged. */
export interface AssetStudioBridgeUploadParams {
  projectId: string;
  fileName: string;
  mime?: string;
  blobId: string;
}

/** `host.preview` without bytes: the studio's own typed refusal, never a transport error's text. */
export interface AssetStudioBridgePreviewRefusal {
  error: unknown;
}

export const ASSET_STUDIO_BLOB_MISSING = "no staged blob for this upload";
export const ASSET_STUDIO_BAD_PARAMS = "the parameters for this method are malformed";
/** The daemon answered a preview with no bytes, or with more than the bridge will transfer. */
export const ASSET_STUDIO_PREVIEW_TOO_LARGE = "the preview is not within the transfer size bounds";

/** Exactly the five fields the bridge validated -- the daemon checks the same five. */
function callIdentity(identity: PluginMachineBridgeIdentity): PluginIdentity {
  return {
    machineId: identity.machineId,
    sessionId: identity.sessionId,
    workspacePath: identity.workspacePath,
    contextId: identity.contextId,
    pluginId: identity.pluginId,
    contributionId: identity.contributionId,
    instanceId: identity.instanceId,
  };
}

function isUploadParams(raw: unknown): raw is AssetStudioBridgeUploadParams {
  if (typeof raw !== "object" || raw === null) return false;
  const p = raw as Record<string, unknown>;
  return (
    typeof p.projectId === "string" && p.projectId.length > 0
    && typeof p.fileName === "string" && p.fileName.length > 0
    && typeof p.blobId === "string" && p.blobId.length > 0
    && (p.mime === undefined || (typeof p.mime === "string" && p.mime.length > 0))
  );
}

/**
 * Register every Asset Studio method on the editor contribution's bridge; one disposer for the lot.
 * Idempotent: `registerMachinePluginBridgeMethod` keys on (plugin, contribution, method) and replaces.
 */
export function registerAssetStudioBridge(): () => void {
  const disposers: (() => void)[] = [registerStudioWorkspaceBridge()];
  const register = (method: string, requiresWrite: boolean, handler: Parameters<typeof registerMachinePluginBridgeMethod>[3]["handler"]) =>
    disposers.push(registerMachinePluginBridgeMethod(ASSET_STUDIO_PLUGIN_ID, ASSET_STUDIO_EDITOR_CONTRIBUTION, method, { requiresWrite, handler }));

  for (const method of ASSET_STUDIO_METHODS) {
    // `download` is reached only through `host.preview`, which redeems the token in this page.
    if (method === "download") continue;
    register(method, WRITE_METHODS.has(method), async (params, identity) =>
      await requirePluginHostRuntime().call(callIdentity(identity), method, params));
  }
  register("upload", true, async (params, identity, context) => await uploadStaged(params, identity, context));
  // Reads, all three: an observer who can open the studio must be able to see it and close it.
  register(HOST_PREVIEW, false, async (params, identity) => await previewBytes(params, identity));
  register(HOST_CLOSE, false, (_params, identity) => closeOwnTab(identity));
  register(HOST_SEND_AGENT, true, (params, identity, context) => {
    const abort = new AbortController();
    const off = context.registerCleanup(() => abort.abort());
    return sendAgent(params, identity, abort.signal).finally(off);
  });

  return () => {
    for (const dispose of disposers) dispose();
  };
}

/** `upload`: take the staged bytes (freeing them whatever happens next) and put them on the wire. */
async function uploadStaged(params: unknown, identity: PluginMachineBridgeIdentity, context: PluginBridgeCallContext): Promise<unknown> {
  if (!isUploadParams(params)) throw new Error(ASSET_STUDIO_BAD_PARAMS);
  const runtime = requirePluginHostRuntime();
  const bytes = context.takeBlob(params.blobId);
  if (bytes === undefined) throw new Error(ASSET_STUDIO_BLOB_MISSING);
  return await runtime.upload(callIdentity(identity), { projectId: params.projectId, fileName: params.fileName }, bytes);
}

/**
 * `host.preview`: redeem a token in the host and hand the frame the bytes it will render or save.
 * The token is parsed, never trusted -- its `byteLength` sizes the buffer this page assembles.
 */
async function previewBytes(params: unknown, identity: PluginMachineBridgeIdentity): Promise<PluginBridgeBinaryResult | AssetStudioBridgePreviewRefusal> {
  const parsed = DownloadToken.safeParse((params as { token?: unknown } | null)?.token);
  if (!parsed.success) throw new Error(ASSET_STUDIO_BAD_PARAMS);
  // Declared past what the bridge will hand over: refused before a byte is asked for, rather than
  // streamed up to `ASSET_MAX_DOWNLOAD_BYTES` (160 MiB) and refused by the check below once it had
  // all arrived. That check stays -- a declaration is parsed, not trusted.
  if (parsed.data.byteLength === 0 || parsed.data.byteLength > PLUGIN_BRIDGE_MAX_BLOB_BYTES) {
    throw new Error(ASSET_STUDIO_PREVIEW_TOO_LARGE);
  }
  let file;
  try {
    file = await requirePluginHostRuntime().download(callIdentity(identity), parsed.data);
  } catch (error: unknown) {
    if (error instanceof AssetStudioDownloadRefused) return { error: error.studioError };
    throw error;
  }
  if (file.bytes.byteLength === 0 || file.bytes.byteLength > PLUGIN_BRIDGE_MAX_BLOB_BYTES) {
    throw new Error(ASSET_STUDIO_PREVIEW_TOO_LARGE);
  }
  // The mime the token declared: what the daemon says the file is, and what the frame's `Blob` needs.
  return pluginBridgeBinaryResult(file.bytes, { mime: file.mime });
}

/** `host.close`: the bridge already proved `instanceId` is this pane's own. `closed: false` is a race, not an error. */
function closeOwnTab(identity: PluginMachineBridgeIdentity): { closed: boolean } {
  return {
    closed: requestPluginInstanceClose({
      pluginId: identity.pluginId, contributionId: identity.contributionId, sessionId: identity.sessionId,
      machineId: identity.machineId, instanceId: identity.instanceId,
      workspacePath: identity.workspacePath, contextId: identity.contextId,
    }),
  };
}

/** `host.sendAgent`: type `text` into the session this tab is bound to. A write: observers may not prompt. */
async function sendAgent(params: unknown, identity: PluginMachineBridgeIdentity, signal?: AbortSignal): Promise<{ sent: boolean }> {
  const text = (params as { text?: unknown } | null)?.text;
  if (typeof text !== "string" || text.trim().length === 0) throw new Error(ASSET_STUDIO_BAD_PARAMS);
  return { sent: await requirePluginHostRuntime().sendInput(callIdentity(identity), text, signal) };
}
