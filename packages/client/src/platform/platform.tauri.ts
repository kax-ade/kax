import type { Theme } from "../theme/schema.js";
import { exportTheme as exportTauriTheme, tauriThemeReader } from "../theme/tauriThemes.js";
import type { Platform } from "./types.js";

export const tauriPlatform: Platform = {
  kind: "tauri",
  hasLocalDaemon: true,
  async getAppVersion() {
    const { getVersion } = await import("@tauri-apps/api/app");
    return getVersion();
  },
  themeReader() {
    return tauriThemeReader();
  },
  async exportTheme(_name, json) {
    await exportTauriTheme(JSON.parse(json) as Theme);
  },
  async createLocalFileSystem(root) {
    const { createLocalFileSystem } = await import("../fs/local.js");
    return createLocalFileSystem(root);
  },
  openExternal(url) {
    if (typeof window !== "undefined") window.open(url, "_blank");
  },
};
