import type { Theme } from "../theme/schema.js";
import { BUILD_VERSION } from "./buildVersion.js";
import { exportThemeTo, themeReaderFor } from "../theme/tauriThemes.js";
import { createTauriLocalDaemon } from "./localDaemon.js";
import { createLocalConfigStore, createTauriConfigStore } from "../store/configStore.js";
import { createLocalCredentialStore, createTauriCredentialStore } from "../store/credentials.js";
import { readPersistedServers } from "../store/store.js";
import { createTauriNotificationSink } from "./notify.js";
import type { Platform } from "./types.js";

export const tauriPlatform: Platform = {
  kind: "tauri",
  hasLocalDaemon: true,
  localDaemon: createTauriLocalDaemon(),
  // `~/.cadre`, the store the CLI and the daemon already use, so this app and they agree about who is
  // signed in. Falls back to `localStorage` where there is no IPC to call - `pnpm dev`, the scenario
  // harness and jsdom all run this same bundle - for the reason `getAppVersion` below splits on the
  // same check.
  credentials: createTauriCredentialStore(createLocalCredentialStore(readPersistedServers)),
  // `~/.cadre/gui/`, beside the accounts - so settings, selection memory and themes are on the
  // machine rather than in a webview profile, and there is one config root instead of three. Falls
  // back to `localStorage` where there is no IPC (`pnpm dev`, scenarios, jsdom).
  config: createTauriConfigStore(createLocalConfigStore()),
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
  // Both go through the same config store as the settings document, so a theme is a document under
  // `~/.cadre/gui/themes/` rather than a file the page opens with a path it built itself.
  themeReader() {
    return themeReaderFor(this.config);
  },
  async exportTheme(_name, json) {
    await exportThemeTo(this.config, JSON.parse(json) as Theme);
  },
  /**
   * The browser hop, through the host process rather than the webview.
   *
   * `window.open(url, "_blank")` is what this used to be, and in a **packaged** window it does
   * nothing at all: measured in the installed app, it returns `null`, no HTTP request reaches the
   * URL, no window appears and nothing is logged, with and without a user gesture (#47). It works in
   * `pnpm dev` and in the scenario harness, which is exactly why it survived - so the Tauri branch
   * asks the Rust side, which calls the opener with the OS's default handler for the scheme.
   *
   * The `window.open` path below is *not* a fallback for a packaged window; it is the one this same
   * bundle takes when it is running in an ordinary browser tab (dev server, scenarios, jsdom), where
   * there is no `invoke` to call and popups genuinely work. `getAppVersion` above splits on the same
   * bridge check for the same reason.
   */
  async openExternal(url) {
    if (typeof window === "undefined") throw new Error("no window to open a browser from");
    if (!("__TAURI_INTERNALS__" in window)) {
      // `null` here means the popup was blocked. Thrown rather than ignored so the caller can say so.
      const opened = window.open(url, "_blank");
      if (opened === null) {
        throw new Error("the browser blocked the new tab");
      }
      // No handle back into this tab for the page opened; see `platform.web.ts`.
      opened.opener = null;
      return;
    }
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_external_url", { url });
  },
  notifications: createTauriNotificationSink(),
};
