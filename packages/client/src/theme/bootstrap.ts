import type { StoreApi } from "zustand/vanilla";
import type { SessionState } from "../store/store.js";
import type { Theme, ThemeMode } from "./schema.js";
import { resolveTheme, type Mode } from "./resolve.js";
import { resolveFonts } from "./fonts.js";
import { applyTheme } from "./apply.js";
import { selectActiveTheme, selectAvailableThemes } from "./availableThemes.js";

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
  let lastTheme: Theme | undefined;
  function apply(): void {
    const st = store.getState();
    /*
      `selectActiveTheme` answers one of three ways. A theme: paint it. The first built-in: `themeId`
      names something a *known* roster says is gone -- a deleted user file, a plugin theme whose
      plugin was just disabled -- and `themeId` itself is left as it is, so turning the plugin back
      on restores the choice without anyone re-picking it. `undefined`: the choice is not resolvable
      *yet* -- the local roster has not arrived, or went away with its connection -- and the right
      paint is the one already on the page, in whatever mode and fonts are current now. Before any
      paint at all (a cold start with a plugin theme persisted), that is the first built-in: a page
      with no theme applied is the raw stylesheet in light mode, whatever the person chose.
    */
    const theme = selectActiveTheme(st) ?? lastTheme ?? selectAvailableThemes(st)[0];
    if (!theme) return;
    lastTheme = theme;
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
