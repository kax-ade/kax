import type { StoreApi } from "zustand/vanilla";
import type { SessionState } from "../store/store.js";
import type { ThemeMode } from "./schema.js";
import { resolveTheme, type Mode } from "./resolve.js";
import { resolveFonts } from "./fonts.js";
import { applyTheme } from "./apply.js";

export function effectiveMode(mode: ThemeMode, prefersDark: boolean): Mode {
  if (mode === "system") return prefersDark ? "dark" : "light";
  return mode;
}

export function startThemeBootstrap(
  store: StoreApi<SessionState>,
  opts: { mql?: MediaQueryList; root?: HTMLElement } = {},
): () => void {
  const mql =
    opts.mql ?? (typeof matchMedia !== "undefined" ? matchMedia("(prefers-color-scheme: dark)") : undefined);

  let lastKey = "";
  function apply(): void {
    const st = store.getState();
    const theme = st.availableThemes.find((t) => t.id === st.themeId) ?? st.availableThemes[0];
    if (!theme) return;
    const mode = effectiveMode(st.themeMode, mql?.matches ?? false);
    const fonts = st.fonts;
    const key = `${theme.id}:${mode}:${fonts.display}|${fonts.body}|${fonts.mono}`;
    if (key === lastKey) return; // skip churn from unrelated store updates (session events, etc.)
    lastKey = key;
    applyTheme({ ...resolveTheme(theme, mode), ...resolveFonts(fonts) }, mode, opts.root);
  }

  apply();
  const unsub = store.subscribe(apply);
  const onChange = (): void => apply();
  mql?.addEventListener?.("change", onChange);

  return () => {
    unsub();
    mql?.removeEventListener?.("change", onChange);
  };
}
