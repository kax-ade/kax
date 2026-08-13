import type { Theme } from "../theme/schema.js";
import { BUILD_VERSION } from "./buildVersion.js";
import { exportTheme as exportTauriTheme, tauriThemeReader } from "../theme/tauriThemes.js";
import { createTauriLocalDaemon } from "./localDaemon.js";
import type { Platform } from "./types.js";

export const tauriPlatform: Platform = {
  kind: "tauri",
  hasLocalDaemon: true,
  localDaemon: createTauriLocalDaemon(),
  async getAppVersion() {
    // `pnpm dev`, the scenario harness and jsdom run this same bundle with no Tauri IPC behind it,
    // and `getVersion()` there can only throw - which is how the About panel came to show "dev"
    // outside a packaged window. The constant is the same value the runtime would have reported
    // (both come from `tauri.conf.json`), so answer from it.
    //
    // Tested for the *bridge*, not wrapped in a `try`, on purpose: inside a real window a failing
    // `getVersion()` means the IPC is broken, and returning a plausible number instead would hide
    // exactly the failure worth seeing.
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return BUILD_VERSION;
    const { getVersion } = await import("@tauri-apps/api/app");
    return getVersion();
  },
  themeReader() {
    return tauriThemeReader();
  },
  async exportTheme(_name, json) {
    await exportTauriTheme(JSON.parse(json) as Theme);
  },
  openExternal(url) {
    if (typeof window !== "undefined") window.open(url, "_blank");
  },
};
