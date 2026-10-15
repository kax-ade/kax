import { BUILD_VERSION } from "./buildVersion.js";
import { createLocalConfigStore } from "../store/configStore.js";
import { createLocalCredentialStore } from "../store/credentials.js";
import { readPersistedServers } from "../store/store.js";
import { createWebNotificationSink } from "./notify.js";
import type { Platform } from "./types.js";

export const webPlatform: Platform = {
  kind: "web",
  hasLocalDaemon: false,
  // No local process to manage from a browser tab.
  localDaemon: null,
  // `localStorage`, because a tab has no `~/.cadre` and no Rust in the page. Not a preference - the
  // only option this target has, which is why it is also the weaker one: `localStorage` is
  // XSS-reachable. Narrowing that means not persisting a permanent secret key in the page at all,
  // which is a different change from this one.
  credentials: createLocalCredentialStore(readPersistedServers),
  // `localStorage` again, and for the same reason: a tab has no `~/.cadre`. The settings document
  // keeps its historical `cadre.settings` key, so nothing about browser mode changed.
  config: createLocalConfigStore(),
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
    const opened = window.open(url, "_blank");
    if (opened === null) {
      throw new Error("the browser blocked the new tab");
    }
    // What `noopener` would have done, done by hand: the opened page must not get a handle on this
    // tab (`window.opener.location = …` is the classic reverse-tabnabbing move). The address may be
    // a plugin's (#1103), so a page the person merely agreed to visit gets no reach back into CADRE.
    opened.opener = null;
  },
  notifications: createWebNotificationSink(),
};
