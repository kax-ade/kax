import type { Platform } from "./types.js";
import { tauriPlatform } from "./platform.tauri.js";
import { webPlatform } from "./platform.web.js";

declare const KAX_TARGET: string | undefined;

export const platform: Platform = typeof KAX_TARGET !== "undefined" && KAX_TARGET === "web"
  ? webPlatform
  : tauriPlatform;

export type { Platform } from "./types.js";
export { tauriPlatform } from "./platform.tauri.js";
export { webPlatform } from "./platform.web.js";
