import type { MachinePluginStateMsg } from "@cadre/protocol";
import { selectLocalMachineId } from "../store/context.js";
import type { SessionState } from "../store/store.js";
import { BUILTIN_THEMES } from "./builtins/index.js";
import { mergeThemes } from "./load.js";
import { pluginThemes } from "./pluginThemes.js";
import type { Theme } from "./schema.js";

type ThemeSources = Pick<SessionState, "contexts" | "machines" | "userThemes">;

/**
 * The plugin roster of the local machine, which is the only machine whose plugins can theme this
 * window: a theme is a client-side preference, and the Plugin Store that turns plugins on is
 * local-only for the same reason. A relay context's machines are never consulted.
 */
export function localPluginRoster(state: Pick<SessionState, "contexts" | "machines">): readonly MachinePluginStateMsg[] | undefined {
  const machineId = selectLocalMachineId(state);
  return machineId ? state.contexts.get("local")?.machines.get(machineId)?.plugins : undefined;
}

/**
 * Stands in for "this window has no local roster", so the second cache level always has an object
 * key. A frozen shared array, so every rosterless state hits the same entry.
 */
const NO_ROSTER: readonly MachinePluginStateMsg[] = Object.freeze([]);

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
 * the local machine's enabled plugins. A built-in id wins a collision, as `mergeThemes` has always
 * decided for user files.
 *
 * A **derivation**, not stored state. The list used to be a store field written from two places,
 * and the second writer -- the asynchronous user-theme load in `platformBootstrap.ts` -- replaced it
 * unconditionally when it resolved, so anything else that had contributed a theme lost it on the
 * first launch that finished reading the disk. Computing the list from its three sources on demand
 * has no second writer to race, and works the same in `main.tsx` and in the scenario registry.
 *
 * Memoised on the identity of the two inputs that change, so a `useSessionState` selector built on
 * it returns the same array across the store updates that have nothing to do with themes (session
 * events, presence), and the theme bootstrap's own dedupe key is not the only thing preventing
 * churn.
 */
export function selectAvailableThemes(state: ThemeSources): Theme[] {
  const user = state.userThemes;
  const roster = localPluginRoster(state) ?? NO_ROSTER;
  let byRoster = cache.get(user);
  if (!byRoster) {
    byRoster = new WeakMap();
    cache.set(user, byRoster);
  }
  const hit = byRoster.get(roster);
  if (hit) return hit;
  const themes = mergeThemes(BUILTIN_THEMES, [...user, ...pluginThemes(roster)]);
  byRoster.set(roster, themes);
  return themes;
}

/**
 * The theme `themeId` names, or the first available one once the local plugin roster proves the
 * choice is unavailable. An unknown roster is not a disabled plugin: returning nothing leaves the
 * last painted theme in place while the daemon answers or the local context is temporarily away.
 */
export function selectActiveTheme(state: ThemeSources & Pick<SessionState, "themeId">): Theme | undefined {
  const themes = selectAvailableThemes(state);
  const selected = themes.find((theme) => theme.id === state.themeId);
  if (selected || localPluginRoster(state) === undefined) return selected;
  return themes[0];
}
