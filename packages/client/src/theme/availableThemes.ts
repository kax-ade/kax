import { selectEnabledAppPlugins } from "../store/enabledAppPlugins.js";
import type { SessionState } from "../store/store.js";
import { BUILTIN_THEMES } from "./builtins/index.js";
import { mergeThemes } from "./load.js";
import { pluginThemes } from "./pluginThemes.js";
import type { Theme } from "./schema.js";

type ThemeSources = Pick<SessionState, "installedPlugins" | "disabledAppPlugins" | "userThemes">;

/**
 * Stands in for "this install has never recorded which plugins it has", so the second cache level
 * always has an object key. A frozen shared array, so every such state hits the same entry.
 */
const NOT_RECORDED: readonly string[] = Object.freeze([]);

/**
 * Keyed by the two inputs rather than by "the last call", because a single-entry cache is only
 * memoisation while one store is asking. Tests, the scenario registry and any window holding two
 * stores interleave their calls, and a single entry would then return a fresh array to each of them
 * in turn -- which for a `useSessionState` selector is not a slow path but a wrong one, since
 * `useSyncExternalStore` requires a cached snapshot and re-renders forever without it. Both levels
 * are `WeakMap`s, so an entry lives exactly as long as the arrays it was computed from.
 */
const cache = new WeakMap<object, WeakMap<object, Theme[]>>();

/**
 * Every theme this window can offer: the built-ins, then the user's own files, then the themes of
 * the plugins this app has installed. A built-in id wins a collision, as `mergeThemes` has always
 * decided for user files. A theme is `app`-level (spec §3, D5): it comes from this build's bundled
 * manifest and the app-wide installed set, never from a machine's roster, so it is there with no
 * daemon in reach.
 *
 * A **derivation**, not stored state. The list used to be a store field written from two places,
 * and the second writer -- the asynchronous user-theme load in `platformBootstrap.ts` -- replaced it
 * unconditionally when it resolved, so anything else that had contributed a theme lost it on the
 * first launch that finished reading the disk. Computing the list from its sources on demand has no
 * second writer to race, and works the same in `main.tsx` and in the scenario registry.
 *
 * Memoised on the identity of the two inputs that change, so a `useSessionState` selector built on
 * it returns the same array across the store updates that have nothing to do with themes (session
 * events, presence), and the theme bootstrap's own dedupe key is not the only thing preventing
 * churn.
 */
export function selectAvailableThemes(state: ThemeSources): Theme[] {
  const user = state.userThemes;
  const installed = selectEnabledAppPlugins(state) ?? NOT_RECORDED;
  let byInstalled = cache.get(user);
  if (!byInstalled) {
    byInstalled = new WeakMap();
    cache.set(user, byInstalled);
  }
  const hit = byInstalled.get(installed);
  if (hit) return hit;
  const themes = mergeThemes(BUILTIN_THEMES, [...user, ...pluginThemes(installed === NOT_RECORDED ? undefined : installed)]);
  byInstalled.set(installed, themes);
  return themes;
}

/**
 * The theme `themeId` names, or the first available one once the installed set proves the choice
 * is unavailable. A set that was never recorded is not an uninstalled plugin: returning nothing
 * leaves the last painted theme in place until the first roster seeds the set.
 */
export function selectActiveTheme(state: ThemeSources & Pick<SessionState, "themeId">): Theme | undefined {
  const themes = selectAvailableThemes(state);
  const selected = themes.find((theme) => theme.id === state.themeId);
  if (selected || state.installedPlugins === undefined) return selected;
  return themes[0];
}
