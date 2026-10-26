import type { ThemeFileReader } from "../theme/tauriThemes.js";
import type { ConfigStore } from "../store/configStore.js";
import type { CredentialStore } from "../store/credentials.js";
import type { LocalDaemon } from "./localDaemon.js";
import type { NotificationSink } from "../notifications/notifier.js";

export interface Platform {
  kind: "tauri" | "web" | "capacitor";
  hasLocalDaemon: boolean;
  /**
   * Start, stop and inspect the daemon on this machine. `null` where there is no local process to
   * manage (the web build), so callers must handle its absence rather than assume a desktop host.
   *
   * Distinct from `hasLocalDaemon`, which answers "can this target talk to a local daemon at all";
   * this answers "can it *manage* one". A contributor running `cadre up` by hand has the former
   * without the app needing the latter.
   */
  localDaemon: LocalDaemon | null;
  /**
   * Where this target keeps relay credentials: `~/.cadre` on the desktop, `localStorage` in a browser
   * tab, which has neither a filesystem nor any Rust in the page. See {@link CredentialStore} for why
   * the split is permanent rather than a migration in progress.
   */
  credentials: CredentialStore;
  /**
   * Where this target keeps the config CADRE owns - settings, scope selection memory, user themes.
   * `~/.cadre/gui/` on the desktop, `localStorage` in a browser tab. See {@link ConfigStore} for what
   * this unified and why credentials are deliberately not part of it.
   */
  config: ConfigStore;
  getAppVersion(): Promise<string>;
  themeReader(): ThemeFileReader | null;
  exportTheme(name: string, json: string): Promise<void>;
  /**
   * Hand `url` to the user's real browser.
   *
   * Asynchronous, and it **rejects** rather than returning a boolean, because the failure this
   * signature exists for was silent: a packaged Tauri window drops `window.open(url, "_blank")` on
   * the floor - `null` back, no request, no error, no log (#47). A caller that can recover (the
   * sign-in panel shows the URL to copy) needs to know it failed; one that cannot must at least not
   * pretend it worked.
   */
  openExternal(url: string): Promise<void>;
  /**
   * Desktop notifications whose click comes back to the page. Optional so a test's platform can
   * leave it out; absent means this target posts none.
   */
  notifications?: NotificationSink;
}
