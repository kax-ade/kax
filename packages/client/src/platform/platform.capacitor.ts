import { createLocalConfigStore } from "../store/configStore.js";
import { createSecureCredentialStore, revokeRefreshToken, type SecureKeyValue } from "../store/secureCredentials.js";
import { webPlatform } from "./platform.web.js";
import type { Platform } from "./types.js";

/**
 * The iOS and Android app: the phone shell (`src/mobile/`) in a Capacitor 8 webview.
 *
 * It differs from {@link webPlatform} where a store app has something better than a browser tab, and
 * nowhere else:
 *
 * - **credentials** live in the Keychain / Keystore ({@link createSecureCredentialStore}), not in
 *   `localStorage`;
 * - **openExternal** goes through `@capacitor/browser`, because `window.open` inside a Capacitor
 *   webview either does nothing or replaces the app's own page;
 * - **getAppVersion** reports the installed bundle's version;
 * - **notifications** are absent: v1 is foreground-only, and a notifier exists to pull a reader back to
 *   an app that is not in front of them.
 *
 * Every native plugin is reached by dynamic `import()`, so this module still loads in Vitest and in
 * the scenario harness, where no native bridge exists. The secure store is the one exception that does
 * not fall back: outside the installed app it refuses, and the phone entry then keeps accounts in
 * memory rather than in the page (see `mobile/main.tsx`). Its plugin's own web fallback is
 * `localStorage`, which is precisely what it exists to avoid.
 */

/** In the webview's storage: cleared on uninstall, unlike the Keychain. See `InstallMarker`. */
const INSTALL_MARKER_KEY = "cadre.mobile.installed";
/** Everything this store writes sits under it, so a reinstall's wipe touches nothing else's items. */
const SECURE_KEY_PREFIX = "cadre.credentials.";

async function isNative(): Promise<boolean> {
  try {
    const { Capacitor } = await import("@capacitor/core");
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

let secureStore: Promise<typeof import("@aparajita/capacitor-secure-storage").SecureStorage> | undefined;
function nativeSecureStore() {
  secureStore ??= (async () => {
    if (!(await isNative())) throw new Error("the secure credential store exists only in the installed app");
    const { SecureStorage, KeychainAccess } = await import("@aparajita/capacitor-secure-storage");
    await SecureStorage.setKeyPrefix(SECURE_KEY_PREFIX);
    // Never to iCloud: these keys belong to this device, and a synced copy is a copy on every device
    // signed in to the same Apple account.
    await SecureStorage.setSynchronize(false);
    // Readable once the phone has been unlocked after a restart, never migrated to another device or
    // restored from a backup onto one.
    await SecureStorage.setDefaultKeychainAccess(KeychainAccess.afterFirstUnlockThisDeviceOnly);
    return SecureStorage;
  })();
  return secureStore;
}

const nativeKeyValue: SecureKeyValue = {
  async get(key) {
    return (await nativeSecureStore()).getItem(key);
  },
  async set(key, value) {
    await (await nativeSecureStore()).setItem(key, value);
  },
  async remove(key) {
    await (await nativeSecureStore()).removeItem(key);
  },
  async keys() {
    return (await nativeSecureStore()).keys();
  },
};

export const capacitorPlatform: Platform = {
  kind: "capacitor",
  hasLocalDaemon: false,
  // A phone is never a machine in v1: nothing to start, stop or inspect.
  localDaemon: null,
  credentials: createSecureCredentialStore(
    nativeKeyValue,
    {
      present: () => typeof localStorage !== "undefined" && localStorage.getItem(INSTALL_MARKER_KEY) !== null,
      write: () => { if (typeof localStorage !== "undefined") localStorage.setItem(INSTALL_MARKER_KEY, "1"); },
    },
    (relayUrl, refreshToken) => revokeRefreshToken(relayUrl, refreshToken),
  ),
  // Settings, themes and scope memory are not secret, and the browser's store serves them as it does there.
  config: createLocalConfigStore(),
  async getAppVersion() {
    if (await isNative()) {
      try {
        const { App } = await import("@capacitor/app");
        return (await App.getInfo()).version;
      } catch { /* fall through to the bundle's own */ }
    }
    return webPlatform.getAppVersion();
  },
  themeReader: () => webPlatform.themeReader(),
  exportTheme: (name, json) => webPlatform.exportTheme(name, json),
  async openExternal(url) {
    if (!(await isNative())) return webPlatform.openExternal(url);
    const { Browser } = await import("@capacitor/browser");
    // Rejects on failure, as the `Platform` contract requires: a caller that can show the URL instead
    // needs to hear that nothing opened.
    await Browser.open({ url });
  },
};
