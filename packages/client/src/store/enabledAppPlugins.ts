import type { SessionState } from "./store.js";
const cache = new WeakMap<readonly string[], WeakMap<readonly string[], string[]>>();
/** Installed app-level plugins minus the locally disabled subset; stable for React selectors. */
export function selectEnabledAppPlugins(state: Pick<SessionState, "installedPlugins" | "disabledAppPlugins">): string[] | undefined {
  const { installedPlugins, disabledAppPlugins } = state;
  if (!installedPlugins || !disabledAppPlugins?.length) return installedPlugins;
  let byDisabled = cache.get(installedPlugins);
  if (!byDisabled) { byDisabled = new WeakMap(); cache.set(installedPlugins, byDisabled); }
  let enabled = byDisabled.get(disabledAppPlugins);
  if (!enabled) { enabled = installedPlugins.filter((id) => !disabledAppPlugins.includes(id)); byDisabled.set(disabledAppPlugins, enabled); }
  return enabled;
}
