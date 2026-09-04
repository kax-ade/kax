/**
 * Godot Design's host-side methods, registered against the generic plugin bridge.
 *
 * `workbench/pluginBridge.ts` is the transport and the policy -- identity, freshness, replay,
 * bounds, the write gate -- and knows no plugin. This file names the endpoints the plugin's frame
 * may call (the upstream package's own RPC endpoints, one bridge method each), says which of them
 * write into the project, and forwards each one at the runtime seam as a `plugin.call` whose
 * `method` is the endpoint. The daemon's answer -- `{ ok, value } | { ok, error }`, `value` being
 * the upstream `RpcResult` untouched -- reaches the frame verbatim.
 *
 * Two things make this more than the plain forward Asset Studio's bridge is, and both are about
 * size. A rendered scene comes back as a PNG data URL, far above the bridge's 64 KiB inline bound,
 * so every answer travels as UTF-8 JSON in a *binary* bridge result ({@link encodeEnvelope}); and an
 * export goes *out* with two such data URLs, so a frame may stage its payload as a blob and name it
 * by id ({@link resolvePayload}). Neither changes what is forwarded, only how it fits through.
 *
 * The write table is an honest UI, not the enforcement: the daemon re-authorises every call.
 */

import {
  GODOT_UI_DESIGN_EDITOR_CONTRIBUTION,
  GODOT_UI_DESIGN_HOST_SEND_AGENT,
  GODOT_UI_DESIGN_MAX_PAYLOAD_BYTES,
  GODOT_UI_DESIGN_METHODS,
  GODOT_UI_DESIGN_PLUGIN_ID,
  GODOT_UI_DESIGN_WRITE_METHODS,
} from "@cadre/godot-ui-design-plugin/contract";
import {
  pluginBridgeBinaryResult,
  registerPluginBridgeMethod,
  type PluginBridgeBinaryResult,
  type PluginBridgeCallContext,
  type PluginBridgeIdentity,
} from "../workbench/pluginBridge.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";
import type { PluginIdentity } from "./pluginClient.js";

export { GODOT_UI_DESIGN_WRITE_METHODS } from "@cadre/godot-ui-design-plugin/contract";

export const GODOT_UI_DESIGN_BAD_PARAMS = "the parameters for this method are malformed";
export const GODOT_UI_DESIGN_BLOB_MISSING = "no staged payload for this call";
export const GODOT_UI_DESIGN_PAYLOAD_NOT_JSON = "the staged payload is not a JSON object";
/** A staged payload above what the daemon can frame to its service (`GODOT_UI_DESIGN_MAX_PAYLOAD_BYTES`). */
export const GODOT_UI_DESIGN_PAYLOAD_TOO_LARGE = "the staged payload is larger than the service frame carries";
/** The daemon's answer, once encoded, is outside what the bridge will hand over. */
export const GODOT_UI_DESIGN_ANSWER_TOO_LARGE = "the answer is not within the transfer size bounds";

/** Exactly the five fields the bridge validated -- the daemon checks the same five. */
function callIdentity(identity: PluginBridgeIdentity): PluginIdentity {
  return {
    machineId: identity.machineId,
    sessionId: identity.sessionId,
    pluginId: identity.pluginId,
    contributionId: identity.contributionId,
    instanceId: identity.instanceId,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The upstream payload for one call: inline under `payload`, or staged under `blobId` (taken --
 * and so freed -- whatever happens next). Exactly one of the two, or the call is malformed.
 */
export function resolvePayload(params: unknown, context: Pick<PluginBridgeCallContext, "takeBlob">): Record<string, unknown> {
  if (!isRecord(params)) throw new Error(GODOT_UI_DESIGN_BAD_PARAMS);
  const inline = params.payload;
  const blobId = params.blobId;
  if (blobId === undefined) {
    if (!isRecord(inline)) throw new Error(GODOT_UI_DESIGN_BAD_PARAMS);
    return inline;
  }
  if (inline !== undefined || typeof blobId !== "string" || blobId.length === 0) throw new Error(GODOT_UI_DESIGN_BAD_PARAMS);
  const bytes = context.takeBlob(blobId);
  if (bytes === undefined) throw new Error(GODOT_UI_DESIGN_BLOB_MISSING);
  // The bridge's own blob ceiling is 32 MiB; the daemon frames at most 8 MiB to the service, and a
  // payload it would refuse is refused here rather than parsed, forwarded and bounced.
  if (bytes.byteLength > GODOT_UI_DESIGN_MAX_PAYLOAD_BYTES) throw new Error(GODOT_UI_DESIGN_PAYLOAD_TOO_LARGE);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error(GODOT_UI_DESIGN_PAYLOAD_NOT_JSON);
  }
  if (!isRecord(parsed)) throw new Error(GODOT_UI_DESIGN_PAYLOAD_NOT_JSON);
  return parsed;
}

/** The daemon's envelope as the bytes the frame decodes; `null` for an answer that was not JSON at all. */
export function encodeEnvelope(envelope: unknown): PluginBridgeBinaryResult {
  const encoded = new TextEncoder().encode(JSON.stringify(envelope ?? null));
  // The bridge recognises a binary result by `bytes instanceof Uint8Array`, in *this* realm. A
  // browser's encoder answers in it; a test environment's may answer from another (jsdom's
  // `TextEncoder` over Node's typed arrays), and only then is a copy taken.
  const bytes = encoded instanceof Uint8Array ? encoded : new Uint8Array(encoded);
  // The same ceiling the service frame has: the daemon cannot have carried more, so more here is a
  // malformed answer, not a large one.
  if (bytes.byteLength === 0 || bytes.byteLength > GODOT_UI_DESIGN_MAX_PAYLOAD_BYTES) throw new Error(GODOT_UI_DESIGN_ANSWER_TOO_LARGE);
  return pluginBridgeBinaryResult(bytes, { encoding: "json" });
}

/**
 * Register every Godot Design method on the editor contribution's bridge; one disposer for the lot.
 * Idempotent: `registerPluginBridgeMethod` keys on (plugin, contribution, method) and replaces.
 */
export function registerGodotUiDesignBridge(): () => void {
  const disposers: (() => void)[] = [];
  for (const method of GODOT_UI_DESIGN_METHODS) {
    disposers.push(registerPluginBridgeMethod(GODOT_UI_DESIGN_PLUGIN_ID, GODOT_UI_DESIGN_EDITOR_CONTRIBUTION, method, {
      requiresWrite: GODOT_UI_DESIGN_WRITE_METHODS.has(method),
      handler: async (params, identity, context) => {
        const payload = resolvePayload(params, context);
        return encodeEnvelope(await requirePluginHostRuntime().call(callIdentity(identity), method, payload));
      },
    }));
  }
  // A write: the generated task lands in the session's composer and is sent. Observers may not prompt.
  disposers.push(registerPluginBridgeMethod(GODOT_UI_DESIGN_PLUGIN_ID, GODOT_UI_DESIGN_EDITOR_CONTRIBUTION, GODOT_UI_DESIGN_HOST_SEND_AGENT, {
    requiresWrite: true,
    handler: (params, identity) => sendAgent(params, identity),
  }));
  return () => {
    for (const dispose of disposers) dispose();
  };
}

/** `host.sendAgent`: type `text` into the session this tab is bound to. */
function sendAgent(params: unknown, identity: PluginBridgeIdentity): { sent: boolean } {
  const text = (params as { text?: unknown } | null)?.text;
  if (typeof text !== "string" || text.trim().length === 0) throw new Error(GODOT_UI_DESIGN_BAD_PARAMS);
  return { sent: requirePluginHostRuntime().sendInput(callIdentity(identity), text) };
}
