import type { Platform } from "./types.js";

export const webPlatform: Platform = {
  kind: "web",
  hasLocalDaemon: false,
  // No local process to manage from a browser tab.
  localDaemon: null,
  async getAppVersion() {
    return "web";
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
  async createLocalFileSystem() {
    return null;
  },
  openExternal(url) {
    if (typeof window !== "undefined") window.open(url, "_blank");
  },
};
