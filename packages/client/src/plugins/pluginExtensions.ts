import type { PluginBridgeCallRequest, PluginBridgeMethodRegistration } from "../workbench/pluginBridge.js";
import { PLUGIN_EXTENSIONS_QUERY, queryExtensions, type PluginExtensionDeps } from "./extensionQuery.js";

export * from "./extensionQuery.js";

/** The bridge registration for {@link PLUGIN_EXTENSIONS_QUERY}, or `undefined` for any other method. */
export function pluginExtensionRegistration(
  request: PluginBridgeCallRequest,
  deps: PluginExtensionDeps | undefined,
): PluginBridgeMethodRegistration | undefined {
  if (request.method !== PLUGIN_EXTENSIONS_QUERY) return undefined;
  return {
    effect: "read",
    handler: async (params, identity) => {
      if (deps === undefined) throw new Error("this host does not compose plugin extensions");
      const point = (params as { point?: unknown } | null | undefined)?.point;
      if (typeof point !== "string" || point.length === 0 || point.length > 160) throw new Error(`${PLUGIN_EXTENSIONS_QUERY} needs a point name`);
      const inner = (params as { params?: unknown }).params;
      return { contributions: await queryExtensions(identity, point, inner, deps) };
    },
  };
}
