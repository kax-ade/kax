/**
 * The plugin roster, mirrored where workbench code can read it with no store and no await.
 */

import type { MachinePluginStateMsg } from "@cadre/protocol";

const byMachine = new Map<string, ReadonlyMap<string, MachinePluginStateMsg>>();

/** Told which machine's roster just changed; the listener re-reads whatever it cares about. */
type RosterListener = (machineId: string) => void;
const rosterListeners = new Set<RosterListener>();

/**
 * What this build knows about one (plugin, contribution) pair on one machine.
 *
 * - `unknown` -- no `machine.plugins.result` has ever landed for this machine. Pending, not denied.
 * - `enabled` -- the roster is known, the plugin is on, and its manifest declares this contribution.
 * - `disabled` -- the roster is known and says no: turned off, uninstalled, or the manifest no
 *   longer declares this contribution. All three are one fact for a caller that only wants to know
 *   whether it may still route here.
 */
export type PluginContributionStatus = "unknown" | "enabled" | "disabled";

/**
 * Replace one machine's plugin roster, and tell every listener that this machine's roster changed.
 */
export function setMachinePlugins(machineId: string, plugins: readonly MachinePluginStateMsg[]): void {
  byMachine.set(machineId, new Map(plugins.map((plugin) => [plugin.manifest.id, plugin] as const)));
  // Snapshotted rather than iterated live, for the reason every such loop in this codebase takes a
  // copy first: a listener that unsubscribes itself must not mutate the set underway.
  for (const listener of [...rosterListeners]) listener(machineId);
}

/**
 * Forget one connection-scoped roster and notify panes so an already-running frame loses its
 * machine write authority immediately -- every frame revokes its bridge. `unknown` is still not a
 * disable decision.
 */
export function clearMachinePlugins(machineId: string): void {
  if (!byMachine.delete(machineId)) return;
  for (const listener of [...rosterListeners]) listener(machineId);
}

/** Forget every connection-scoped roster, notifying each affected machine exactly once. */
export function clearAllMachinePlugins(): void {
  const machineIds = [...byMachine.keys()];
  byMachine.clear();
  for (const machineId of machineIds) {
    for (const listener of [...rosterListeners]) listener(machineId);
  }
}

/** Whether any `machine.plugins.result` has ever been mirrored for this machine. */
export function hasMachinePlugins(machineId: string): boolean {
  return byMachine.has(machineId);
}

/** Every cached roster entry for one machine, in no particular order. Empty when nothing was read. */
export function machinePlugins(machineId: string): MachinePluginStateMsg[] {
  return [...(byMachine.get(machineId)?.values() ?? [])];
}

/** One machine's cached roster entry for one plugin, or `undefined` if nothing has been read yet. */
export function machinePlugin(machineId: string, pluginId: string): MachinePluginStateMsg | undefined {
  return byMachine.get(machineId)?.get(pluginId);
}

/**
 * The first machine whose roster reports this plugin at all, enabled or not: somewhere its
 * package's files can be read from. For an `app`-level frame, which no machine gates but whose
 * document is still a file in some machine's package; never an answer to whether it may load.
 */
export function machineReportingPlugin(pluginId: string): string | undefined {
  for (const [machineId, roster] of byMachine) if (roster.has(pluginId)) return machineId;
  return undefined;
}

/**
 * The tri-state answer restoration and the pane both branch on. See
 * {@link PluginContributionStatus} for what each value means and why `unknown` is not `disabled`.
 */
export function pluginContributionStatus(
  machineId: string,
  pluginId: string,
  contributionId: string,
): PluginContributionStatus {
  if (!byMachine.has(machineId)) return "unknown";
  const plugin = machinePlugin(machineId, pluginId);
  if (!plugin?.enabled || plugin.blocked?.length) return "disabled";
  return plugin.manifest.contributions.some((contribution) => contribution.id === contributionId)
    ? "enabled"
    : "disabled";
}

/**
 * Whether `pluginId` is enabled on `machineId` **and** currently declares a contribution named
 * `contributionId` -- {@link pluginContributionStatus} collapsed to the one question a caller with
 * nothing to do about `unknown` is asking. Note that it answers `false` for a pending roster, so
 * anything that must *wait* rather than refuse has to read the status itself.
 */
export function isPluginContributionEnabled(
  machineId: string,
  pluginId: string,
  contributionId: string,
): boolean {
  return pluginContributionStatus(machineId, pluginId, contributionId) === "enabled";
}

/**
 * Called whenever one machine's roster is written, whatever changed in it -- the general
 * subscription that replaced an earlier disabled-only one.
 *
 * The narrower callback could not express the arrival that matters most: a machine going from
 * "never read" to "read", which turns on every pending pane that was holding a tab open without a
 * frame. A listener re-reads {@link pluginContributionStatus} for whatever it holds and reconciles.
 */
export function onMachinePluginsChanged(listener: RosterListener): () => void {
  rosterListeners.add(listener);
  return () => rosterListeners.delete(listener);
}

/** Test hook: how many roster listeners are live, so a leak is a failing assertion, not a slow one. */
export function pluginRegistryListenerCount(): number {
  return rosterListeners.size;
}

/** Test hook: drop every roster and listener this module holds, so one case cannot leak into the next. */
export function resetPluginRegistry(): void {
  byMachine.clear();
  rosterListeners.clear();
}
