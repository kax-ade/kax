import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod } from "../workbench/pluginBridge.js";
import { machinePlugin } from "../workbench/pluginRegistry.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";

/** Check the native reply in the trusted host; opaque plugin frames have no SubtleCrypto.
 * GLBs use the existing transferred-byte channel, whose JSON metadata floor is only 64 KiB.
 */
export async function modelPreviewBytes(raw: unknown): Promise<unknown> {
  const reply = raw as {ok?: boolean; value?: {base64?: unknown; size?: unknown; sha256?: unknown; clips?: unknown}};
  if (reply?.ok !== true) return raw;
  const value = reply.value;
  if (!value || typeof value.base64 !== "string" || value.base64.length > 5592408 || !Number.isSafeInteger(value.size) ||
    (value.size as number) < 20 || (value.size as number) > 4194304 || typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.sha256)) throw new Error("Invalid in-memory model preview.");
  const binary = atob(value.base64);
  if (binary.length !== value.size) throw new Error("The model preview was truncated.");
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.buffer))].map(byte => byte.toString(16).padStart(2,"0")).join("");
  if (digest !== value.sha256) throw new Error("The model preview fingerprint changed.");
  return pluginBridgeBinaryResult(bytes, {ok:true,value:{size:value.size,sha256:value.sha256,clips:value.clips}});
}

/** The viewer's narrow access to the existing Game Design file service. */
export function registerGameModelBridge(): () => void {
  const disposers = ["model.read", "model.library", "model.preview", "model.apply", "model.replace", "model.rollback"].map(method =>
    registerMachinePluginBridgeMethod("cadre.3d-previewer", "cadre.3d-previewer.editor", method, {
      requiresWrite: method === "model.apply" || method === "model.replace" || method === "model.rollback",
      effect: method === "model.apply" || method === "model.replace" || method === "model.rollback" ? "confirm" : "read",
      async handler(params, identity) {
        if (!machinePlugin(identity.machineId, "cadre.game-design")?.enabled) throw new Error("Enable Game Design for file-backed model actions.");
        if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Invalid model action parameters.");
        const input = params as Record<string, unknown>;
        // The viewer is bound to one workspace. Subfolder redirection belongs to the catalogue.
        if (input.game !== undefined && input.game !== "") throw new Error("Open the game itself as this viewer's project.");
        const result = await requirePluginHostRuntime().call({ ...identity, pluginId: "cadre.game-design", contributionId: "cadre.game-design.assets" }, method, params);
        return method === "model.preview" ? modelPreviewBytes(result) : result;
      },
    }));
  return () => { for (const dispose of disposers) dispose(); };
}
