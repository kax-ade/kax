import { builtinProviderPluginId, type MachinePluginStateMsg, type Vendor } from "@cadre/protocol";

/** An explicit plugin decision outranks a cached CLI capability or successful probe. */
export function providerPluginOff(machine: { plugins?: readonly (Pick<MachinePluginStateMsg, "manifest" | "enabled"> & Pick<Partial<MachinePluginStateMsg>, "blocked">)[] } | undefined, vendor: Vendor | undefined): boolean {
  if (vendor === undefined) return false;
  return machine?.plugins?.some((plugin) => plugin.manifest.id === builtinProviderPluginId(vendor) && (!plugin.enabled || (plugin.blocked?.length ?? 0) > 0)) ?? false;
}
