import { BUILD_VERSION } from "./buildVersion.js";
import type { Platform } from "./types.js";

export const webPlatform: Platform = {
  kind: "web",
  hasLocalDaemon: false,
  // No local process to manage from a browser tab.
  localDaemon: null,
  // There is no Tauri runtime to ask, so the version comes from the bundle it was built into.
  async getAppVersion() {
    return BUILD_VERSION;
  },
  themeReader() {
    return null;
  },
  async exportTheme(name, json) {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${name}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  },
  openExternal(url) {
    if (typeof window !== "undefined") window.open(url, "_blank");
  },
};
