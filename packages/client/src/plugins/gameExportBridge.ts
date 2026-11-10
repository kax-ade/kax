import { PLUGIN_ID, EDITOR_ID } from "@cadre/game-export-plugin/contract";
import { registerMachinePluginBridgeMethod, pluginBridgeBinaryResult, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";
import { saveStudioExport } from "../platform/studio-export.js";

const CHUNK = 256 * 1024;
const binary = (value: unknown) => pluginBridgeBinaryResult(new TextEncoder().encode(JSON.stringify(value)), { encoding: "json" });
export function registerGameExportBridge(options: { isLocal(identity: PluginMachineBridgeIdentity): boolean }): () => void {
  let saving = false;
  const disposers = ["export.review", "export.release", "export.save"].map(method => registerMachinePluginBridgeMethod(PLUGIN_ID, EDITOR_ID, method, {
    requiresWrite: true,
    handler: async (params, identity, context) => {
      const failure = () => binary({ ok: false, error: { code: "GAME_EXPORT", message: "Export unavailable, cancelled or incomplete. Review the output again." } });
      const runtime = requirePluginHostRuntime();
      if (!options.isLocal(identity) || !params || typeof params !== "object" || Array.isArray(params) || JSON.stringify(params).length > 4096) return failure();
      if (method !== "export.save") {
        try { return binary(await runtime.call(identity, method, params)); }
        catch { return failure(); }
      }
      const { id, sizeBytes, sha256 } = params as Record<string, unknown>;
      if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id) || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)
        || typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > 136 * 1024 * 1024 || saving) return failure();
      saving = true;
      let closed = false;
      const cleanup = context.registerCleanup(() => { closed = true; });
      const current = () => !closed && options.isLocal(identity) && runtime.isPluginInstalled?.(identity.pluginId) !== false
        && runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId);
      try {
        const bytes = new Uint8Array(sizeBytes);
        for (let offset = 0; offset < sizeBytes; offset += CHUNK) {
          if (!current()) return failure();
          const result = await runtime.call(identity, "export.chunk", { id, offset }) as { ok?: boolean; value?: { id?: string; offset?: number; total?: number; sha256?: string; base64?: string } };
          if (!current()) return failure();
          const value = result.value;
          if (!result.ok || value?.id !== id || value.offset !== offset || value.total !== sizeBytes || value.sha256 !== sha256
            || typeof value.base64 !== "string" || value.base64.length > Math.ceil(CHUNK / 3) * 4) return failure();
          const chunk = Uint8Array.from(atob(value.base64), c => c.charCodeAt(0));
          if (chunk.length !== Math.min(CHUNK, sizeBytes - offset)) return failure();
          bytes.set(chunk, offset);
        }
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");
        if (!current() || digest !== sha256) return failure();
        // Use the host save path: opaque plugin-frame blob navigation is unreliable in WKWebView.
        return binary({ ok: true, value: await saveStudioExport("game-export.zip", "application/zip", bytes, { stillAuthorized: current }) });
      } catch { return failure(); }
      finally { saving = false; cleanup(); }
    },
  }));
  return () => disposers.forEach(dispose => dispose());
}
