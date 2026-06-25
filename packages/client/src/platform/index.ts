import type { Platform } from "./types.js";
import { tauriPlatform } from "./platform.tauri.js";
import { webPlatform } from "./platform.web.js";

declare const CADRE_TARGET: string | undefined;

export const platform: Platform = typeof CADRE_TARGET !== "undefined" && CADRE_TARGET === "web"
  ? webPlatform
  : tauriPlatform;

export type { Platform } from "./types.js";
export { tauriPlatform } from "./platform.tauri.js";
export { webPlatform } from "./platform.web.js";
