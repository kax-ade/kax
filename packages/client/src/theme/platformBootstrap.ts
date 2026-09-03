import type { StoreApi } from "zustand/vanilla";
import type { Platform } from "../platform/types.js";
import type { SessionState } from "../store/store.js";
import { startThemeBootstrap } from "./bootstrap.js";
import { loadUserThemes } from "./load.js";

export function bootstrapPlatformThemes(
  store: StoreApi<SessionState>,
  platform: Platform,
  onWarn: (message: string) => void = (message) => console.warn(message),
): void {
  // The built-ins need no write: `selectAvailableThemes` always starts from them, so the bootstrap
  // below paints one on its first run whether or not the disk ever answers.
  startThemeBootstrap(store);

  const reader = platform.themeReader();
  if (!reader) return;

  /*
    Bring pre-unification themes across before listing, once.

    Themes used to be files in `$APPCONFIG/themes`, written by the page through `tauri-plugin-fs`.
    That plugin is gone, so without this a user who had exported one would find it silently missing -
    the reader would list an empty directory and report no error. Idempotent, and a no-op on the web
    target and in any window with no IPC bridge.

    Chained rather than awaited in parallel: the import has to finish before the list, or a first
    launch would race it and show the themes only after a restart.
  */
  void platform.config
    .importLegacyThemes()
    .then((copied) => {
      if (copied > 0) console.info(`[cadre] brought ${copied} theme(s) across from the previous location`);
    })
    // Reported, not fatal: the built-ins are already applied and a failed import costs the user's own
    // themes rather than the app.
    .catch((error: unknown) => { onWarn(`could not import themes from the previous location: ${String(error)}`); })
    .then(() => loadUserThemes(reader, onWarn))
    .then((user) => {
      if (user.length) store.getState().setUserThemes(user);
    });
}
