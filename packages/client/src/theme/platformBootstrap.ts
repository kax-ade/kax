import type { StoreApi } from "zustand/vanilla";
import type { Platform } from "../platform/types.js";
import type { SessionState } from "../store/store.js";
import { BUILTIN_THEMES } from "./builtins/index.js";
import { startThemeBootstrap } from "./bootstrap.js";
import { loadUserThemes, mergeThemes } from "./load.js";

export function bootstrapPlatformThemes(
  store: StoreApi<SessionState>,
  platform: Platform,
  onWarn: (message: string) => void = (message) => console.warn(message),
): void {
  store.getState().setAvailableThemes(BUILTIN_THEMES);
  startThemeBootstrap(store);

  const reader = platform.themeReader();
  if (!reader) return;

  void loadUserThemes(reader, onWarn).then((user) => {
    if (user.length) store.getState().setAvailableThemes(mergeThemes(BUILTIN_THEMES, user));
  });
}
