import { EDITOR_ID, METHODS, PLUGIN_ID } from "@cadre/gear-zero-assets-plugin/contract";
import { isPbrEnvironment } from "@cadre/3d-previewer-plugin/contract";
import { DownloadToken } from "./assetStudioContract.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";
import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { grantGearZeroAllowance } from "./gearZeroAllowance.js";
import { purchaseGearZeroAsset } from "./gearZeroPurchase.js";

type Options = {
  isLocal(identity: PluginMachineBridgeIdentity): boolean;
  workspaceFor(identity: PluginMachineBridgeIdentity): string | undefined;
  refreshFiles?(identity: PluginMachineBridgeIdentity, path: string): Promise<void>;
};
export function registerGearZeroAssetsBridge(options: Options): () => void {
  const imported = new Map<string, { path: string; relative: string; generation: number }>();
  const disposers: (() => void)[] = [];
  for (const method of [...METHODS, "host.appearance", "host.environment", "host.reveal", "host.copyPath"] as const) {
    disposers.push(registerMachinePluginBridgeMethod(PLUGIN_ID, EDITOR_ID, method, {
      requiresWrite: method === "assets.import" || method === "assets.purchase" || ["generation.grant", "generation.revoke", "generation.submit", "generation.job"].includes(method) || method.startsWith("auth."),
      handler: async (raw, identity, context) => {
        if (!options.isLocal(identity)) return { ok: false, error: { message: "The asset library requires a local desktop connection.", code: "LOCAL_MAC_REQUIRED" } };
        if (!raw || typeof raw !== "object" || Array.isArray(raw) || JSON.stringify(raw).length > 24_000) throw new Error("Invalid asset library parameters.");
        const params = raw as Record<string, unknown>, runtime = requirePluginHostRuntime();
        const key = JSON.stringify(identity);
        if (method === "host.appearance") return { dark: document.documentElement.classList.contains("dark"), hasProject: options.workspaceFor(identity) !== undefined, hasSession: !!identity.sessionId };
        if (method === "host.environment") {
          if (!isPbrEnvironment(params.name)) throw new Error("Invalid lighting environment.");
          const { PBR_ENV_ASSET_URLS } = await import("@cadre/3d-previewer-plugin/assets");
          const response = await fetch(PBR_ENV_ASSET_URLS[params.name]);
          if (!response.ok) throw new Error("Unable to load the built-in lighting environment.");
          return pluginBridgeBinaryResult(new Uint8Array(await response.arrayBuffer()), { mime: "image/vnd.radiance" });
        }
        if (method === "host.reveal" || method === "host.copyPath") {
          const receipt = imported.get(key), root = options.workspaceFor(identity);
          if (!receipt || receipt.generation !== params.viewGeneration || !root || receipt.path !== `${root.replace(/\/$/, "")}/${receipt.relative}`) throw new Error("Import an asset into this project first.");
          if (method === "host.copyPath") await navigator.clipboard.writeText(receipt.relative);
          else {
            return runtime.call(identity, "assets.reveal", { ...params, path: receipt.relative });
          }
          return { ok: true, value: { done: true } };
        }
        if (!Number.isSafeInteger(params.viewGeneration) || Number(params.viewGeneration) < 0) throw new Error("Invalid view generation.");
        if (method === "view.open" || method === "view.reset" || method.startsWith("auth.")) imported.delete(key);
        const controller = new AbortController();
        const off = context.registerCleanup(() => {
          controller.abort();
          imported.delete(key);
          void runtime.call(identity, "view.reset", { viewGeneration: params.viewGeneration }).catch(() => undefined);
        });
        try {
          const result = await (method === "assets.purchase" ? purchaseGearZeroAsset(runtime, identity, params, controller.signal, () => requirePluginHostRuntime() === runtime && options.isLocal(identity)) : method === "generation.grant" ? grantGearZeroAllowance(runtime, identity, params, controller.signal) : runtime.call(identity, method, params)) as { ok?: boolean; value?: Record<string, unknown> };
          if (method === "assets.read" && result.ok) {
            const token = DownloadToken.parse(result.value);
            if (token.byteLength > 32 * 1024 * 1024) throw new Error("Preview exceeds the 32 MiB limit.");
            const file = await runtime.download(identity, token);
            return pluginBridgeBinaryResult(file.bytes, { mime: file.mime });
          }
          if (method === "assets.import" && result.ok) {
            const root = options.workspaceFor(identity), relative = result.value?.path;
            if (root && typeof relative === "string" && relative.split("/").every(p => p && p !== "." && p !== "..") && !relative.includes("\\")) {
              imported.set(key, { path: `${root.replace(/\/$/, "")}/${relative}`, relative, generation: Number(params.viewGeneration) });
              // The filesystem provider has no external watcher. Refresh its tree after a daemon write.
              void options.refreshFiles?.(identity, `${root.replace(/\/$/, "")}/${relative}`).catch(error => console.warn("Asset imported; explorer refresh failed", error));
            }
          }
          return pluginBridgeBinaryResult(new TextEncoder().encode(JSON.stringify(result)), { encoding: "json" });
        } finally { off(); }
      },
    }));
  }
  return () => { imported.clear(); disposers.forEach(dispose => dispose()); };
}
