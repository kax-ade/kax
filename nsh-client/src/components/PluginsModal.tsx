import { Scroll, Text, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import type { KaxStore } from "../store";
import type { MachinePluginState } from "../types";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function lifecycleBadgeClass(plugin: MachinePluginState): string {
  const st = (plugin.lifecycleState || "").toLowerCase();
  if (!plugin.enabled || st === "disabled") return "bg-muted";
  if (st === "active" || st === "running") return "bg-emerald-500/15";
  if (st === "error" || st === "failed" || (plugin.blocked && plugin.blocked.length > 0)) {
    return "bg-red-500/15";
  }
  return "bg-primary/15";
}

function lifecycleTextClass(plugin: MachinePluginState): string {
  const st = (plugin.lifecycleState || "").toLowerCase();
  if (!plugin.enabled || st === "disabled") return "text-muted-foreground";
  if (st === "active" || st === "running") return "text-emerald-500";
  if (st === "error" || st === "failed" || (plugin.blocked && plugin.blocked.length > 0)) {
    return "text-red-500";
  }
  return "text-primary";
}

/**
 * Phase 6 Native Plugins & `.nshpkg` Extension Registry Dialog.
 * Displays:
 * 1. Live daemon plugin rosters (`machine.plugins.result`) across local & remote machines
 * 2. Local disk inventory (`NativePlugins.listInstalledPackages`) including signed `.nshpkg`
 *    native UI extension bundles that replace legacy iframe WebViews.
 */
export function PluginsModal(props: { store: KaxStore }) {
  const { store } = props;

  const rosterEntries = () => Object.entries(store.machinePlugins());
  const inventory = () => store.localPluginInventory();

  return (
    <Dialog
      testID="plugins-dialog"
      open={store.pluginsOpen()}
      animation="fade"
      accessibilityLabel="Kax Plugins"
      backdropClass="bg-black/50"
      class="w-[620px] max-w-[92%] max-h-[84%] rounded-xl border border-border bg-card shadow-lg overflow-hidden flex-col"
      onOpenChange={(e) => store.pluginsOpen.set(e.open)}
    >
      {/* Header */}
      <View class="px-4 py-3 border-b border-border flex-row items-center justify-between gap-2">
        <View class="flex-1">
          <Text class="text-foreground text-sm font-semibold">Plugins & Native Extensions</Text>
          <Text class="text-muted-foreground text-xs">
            Daemon Rust/out-of-process plugins + signed `.nshpkg` native UI extensions
          </Text>
        </View>
        <View class="flex-row items-center gap-1.5">
          <Button
            testID="plugins-refresh-btn"
            class="px-2.5 py-1 rounded bg-muted hover:bg-muted/80"
            onPress={() => store.refreshPlugins()}
          >
            <Text class="text-foreground text-xs">Refresh</Text>
          </Button>
          <Button
            testID="plugins-close-btn"
            class="px-2.5 py-1 rounded bg-muted hover:bg-muted/80"
            onPress={() => store.pluginsOpen.set(false)}
          >
            <Text class="text-foreground text-xs">Close</Text>
          </Button>
        </View>
      </View>

      <Scroll class="flex-1" contentClass="p-4 gap-4">
        {/* Live Daemon Plugin Rosters */}
        <View class="gap-2">
          <Text class="text-muted-foreground text-xs font-semibold">
            {`ACTIVE DAEMON PLUGINS (${store.loadedPluginCount()})`}
          </Text>

          {rosterEntries().length === 0 ? (
            <View class="p-3 rounded-lg bg-background border border-border gap-1">
              <Text class="text-foreground text-xs font-medium">No plugin roster received yet</Text>
              <Text class="text-muted-foreground text-[11px]">
                Connect to your local `kaxd` daemon or an E2E relay machine to load active
                providers and plugins (`machine.plugins.read`).
              </Text>
            </View>
          ) : (
            rosterEntries().map(([machineId, plugins]) => (
              <View class="gap-2">
                <Text class="text-muted-foreground text-[11px] font-medium">
                  {`Machine: ${store.machineDisplayName(machineId)} (${plugins.length})`}
                </Text>
                {plugins.length === 0 ? (
                  <Text class="text-muted-foreground text-xs px-1">
                    No plugins loaded on this machine.
                  </Text>
                ) : (
                  plugins.map((plugin) => {
                    const contribKinds = Array.from(
                      new Set(
                        (plugin.manifest.contributions ?? [])
                          .map((c) => c.kind)
                          .filter((k): k is string => Boolean(k)),
                      ),
                    );
                    return (
                      <View
                        testID={`plugin-card-${plugin.manifest.id}`}
                        class="p-3 rounded-lg bg-background border border-border gap-1.5"
                      >
                        <View class="flex-row items-center justify-between gap-2">
                          <View class="flex-row items-center gap-2 flex-1">
                            <Text class="text-foreground text-xs font-semibold truncate">
                              {plugin.manifest.name || plugin.manifest.id}
                            </Text>
                            <Text class="text-muted-foreground text-[10px] font-mono">
                              {`v${plugin.manifest.version}`}
                            </Text>
                          </View>
                          <View class={`px-2 py-0.5 rounded ${lifecycleBadgeClass(plugin)}`}>
                            <Text class={`text-[10px] font-medium ${lifecycleTextClass(plugin)}`}>
                              {plugin.enabled
                                ? plugin.lifecycleState || "enabled"
                                : "disabled"}
                            </Text>
                          </View>
                        </View>

                        {plugin.manifest.description ? (
                          <Text class="text-muted-foreground text-[11px]">
                            {plugin.manifest.description}
                          </Text>
                        ) : null}

                        <View class="flex-row flex-wrap items-center gap-1.5">
                          <View class="px-1.5 py-0.5 rounded bg-muted">
                            <Text class="text-muted-foreground text-[10px] font-mono">
                              {plugin.manifest.id}
                            </Text>
                          </View>
                          {contribKinds.map((kind) => (
                            <View class="px-1.5 py-0.5 rounded bg-primary/10">
                              <Text class="text-primary text-[10px]">{kind}</Text>
                            </View>
                          ))}
                        </View>

                        {plugin.blocked && plugin.blocked.length > 0 ? (
                          <Text class="text-red-500 text-[11px]">
                            {`Blocked: ${plugin.blocked.join(", ")}`}
                          </Text>
                        ) : null}
                      </View>
                    );
                  })
                )}
              </View>
            ))
          )}
        </View>

        {/* Local Disk Inventory & .nshpkg Native UI Extensions */}
        <View class="gap-2">
          <Text class="text-muted-foreground text-xs font-semibold">
            NATIVE UI PACKAGES (.nshpkg) & LOCAL DISK INVENTORY
          </Text>

          <View class="p-3 rounded-lg bg-background border border-border gap-2">
            <Text class="text-muted-foreground text-[11px] font-mono truncate">
              {inventory().pluginsDir || "~/.kax/plugins"}
            </Text>

            {inventory().daemonPackages.length === 0 && inventory().nshPackages.length === 0 ? (
              <Text class="text-muted-foreground text-xs">
                No local plugin packages found on disk yet. Place daemon plugins or signed
                `.nshpkg` native UI bundles in this directory (`nsh publish` / `nsh verify`).
              </Text>
            ) : (
              <View class="gap-2">
                {inventory().daemonPackages.map((pkg) => (
                  <View class="p-2 rounded bg-muted/40 flex-row items-center justify-between gap-2">
                    <View class="flex-1">
                      <Text class="text-foreground text-xs font-medium truncate">
                        {`${pkg.name} (${pkg.id} v${pkg.version})`}
                      </Text>
                      <Text class="text-muted-foreground text-[10px] truncate">{pkg.path}</Text>
                    </View>
                    <View
                      class={
                        pkg.hasNativeUiPackage
                          ? "px-2 py-0.5 rounded bg-emerald-500/15"
                          : "px-2 py-0.5 rounded bg-muted"
                      }
                    >
                      <Text
                        class={
                          pkg.hasNativeUiPackage
                            ? "text-emerald-500 text-[10px] font-medium"
                            : "text-muted-foreground text-[10px]"
                        }
                      >
                        {pkg.hasNativeUiPackage ? ".nshpkg UI" : "Headless"}
                      </Text>
                    </View>
                  </View>
                ))}

                {inventory().nshPackages.map((pkg) => (
                  <View class="p-2 rounded bg-primary/10 flex-row items-center justify-between gap-2">
                    <Text class="text-primary text-xs font-mono truncate flex-1">
                      {pkg.fileName}
                    </Text>
                    <Text class="text-primary/80 text-[10px] font-mono">
                      {formatBytes(pkg.bytes)}
                    </Text>
                  </View>
                ))}
              </View>
            )}
          </View>
        </View>
      </Scroll>
    </Dialog>
  );
}
