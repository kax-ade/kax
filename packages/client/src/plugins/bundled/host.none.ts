/**
 * `#bundled-plugins/host` for a checkout without `plugins/` (#740): no bundled plugin, so no bridge
 * to register, no host callback to offer and no notice to raise. See `api.ts`.
 */
import type { BundledPluginHost } from "./api.js";

const nothing = () => {};

export const registerBundledBridges: BundledPluginHost["registerBundledBridges"] = () => nothing;
export const bundledPluginRuntime: BundledPluginHost["bundledPluginRuntime"] = () => ({});
export const registerBundledWidgetBridges: BundledPluginHost["registerBundledWidgetBridges"] = () => nothing;
export const BundledPluginNotices: BundledPluginHost["BundledPluginNotices"] = () => null;
