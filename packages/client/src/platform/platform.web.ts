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
  async openExternal(url) {
    if (typeof window === "undefined") throw new Error("no window to open a browser from");
    // A blocked popup returns `null`, and a caller that shows the URL instead needs to hear about
    // it. `noopener` is deliberately not passed: it forces the return value to `null` on success
    // too, which would make every open indistinguishable from a blocked one.
    if (window.open(url, "_blank") === null) {
      throw new Error("the browser blocked the new tab");
    }
  },
};
