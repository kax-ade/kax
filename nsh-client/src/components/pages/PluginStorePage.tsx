import { computed, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import type { KaxStore } from "../../store";
import type { MachinePluginState } from "../../types";
import { Icon } from "../../ui/icons";
import { EYEBROW, PAGE_TITLE, SECTION_LABEL } from "../../ui/tokens";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function lifecycleTone(plugin: MachinePluginState): { bg: string; text: string } {
  const st = (plugin.lifecycleState || "").toLowerCase();
  if (!plugin.enabled || st === "disabled") {
    return { bg: "bg-muted", text: "text-muted-foreground" };
  }
  if (st === "active" || st === "running") {
    return { bg: "bg-ok/15", text: "text-ok" };
  }
  if (st === "error" || st === "failed" || (plugin.blocked && plugin.blocked.length > 0)) {
    return { bg: "bg-destructive/15", text: "text-destructive" };
  }
  return { bg: "bg-accent", text: "text-primary-ink" };
}

/**
 * Mirrors `packages/client/src/components/workspacePages/PluginStorePage.tsx`:
 * Searchable daemon plugin roster + contribution-kind filter pills + local `.nshpkg`
 * native UI extension inventory.
 */
export function PluginStorePage(props: { store: KaxStore }) {
  const { store } = props;
  const search = signal<string>("");
  const kindFilter = signal<string>("all");

  const allEntries = computed<{ machineId: string; plugin: MachinePluginState }[]>(() => {
    const out: { machineId: string; plugin: MachinePluginState }[] = [];
    for (const [machineId, list] of Object.entries(store.machinePlugins())) {
      for (const plugin of list) {
        out.push({ machineId, plugin });
      }
    }
    return out;
  });

  const availableKinds = computed<string[]>(() => {
    const set = new Set<string>();
    for (const { plugin } of allEntries()) {
      for (const c of plugin.manifest.contributions ?? []) {
        if (c.kind) set.add(c.kind);
      }
    }
    return ["all", ...[...set].sort()];
  });

  const filteredEntries = computed(() => {
    const q = search().trim().toLowerCase();
    const kf = kindFilter();
    return allEntries().filter(({ plugin }) => {
      if (kf !== "all") {
        const hasKind = (plugin.manifest.contributions ?? []).some((c) => c.kind === kf);
        if (!hasKind) return false;
      }
      if (!q) return true;
      const hay = `${plugin.manifest.name} ${plugin.manifest.id} ${plugin.manifest.description ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
  });

  const inventory = () => store.localPluginInventory();

  return (
    <Scroll class="flex-1 bg-background" contentClass="p-6 items-center">
      <View class="w-full max-w-3xl gap-5">
        <View class="flex-row items-center justify-between gap-3">
          <View class="gap-0.5">
            <Text class={PAGE_TITLE}>Plugins & Native Extensions</Text>
            <Text class="text-muted-foreground text-xs">
              Daemon Rust/out-of-process plugins (`machine.plugins.read`) + signed `.nshpkg` native UI bundles
            </Text>
          </View>
          <Button
            testID="plugin-store-refresh-btn"
            class="px-2.5 py-1.5 rounded-md bg-card border border-border hover:bg-row-hover flex-row items-center gap-1.5"
            onPress={() => store.refreshPlugins()}
          >
            <Icon name="refresh" size={13} tone="muted" />
            <Text class="text-foreground text-xs">Refresh</Text>
          </Button>
        </View>

        {/* Search & Contribution Kind Filters */}
        <View class="gap-2">
          <View class="flex-row items-center gap-2 px-3 py-1.5 rounded-lg bg-card border border-input/60">
            <Icon name="search" size={14} tone="muted" />
            <Input
              testID="plugin-store-search-input"
              class="flex-1 bg-transparent text-foreground text-sm"
              placeholder="Filter plugins by name, id, or description..."
              value={search()}
              onChange={(e) => search.set(e.value)}
            />
          </View>

          <View class="flex-row flex-wrap gap-1.5">
            {availableKinds().map((kind) => (
              <Button
                class={
                  kindFilter() === kind
                    ? "px-2.5 py-1 rounded-full bg-primary"
                    : "px-2.5 py-1 rounded-full bg-card border border-border hover:bg-row-hover"
                }
                onPress={() => kindFilter.set(kind)}
              >
                <Text
                  class={
                    kindFilter() === kind
                      ? "text-primary-foreground text-[11px] font-medium"
                      : "text-foreground text-[11px]"
                  }
                >
                  {kind === "all" ? `All (${allEntries().length})` : kind}
                </Text>
              </Button>
            ))}
          </View>
        </View>

        {/* Active Daemon Plugins */}
        <View class="gap-2">
          <Text class={SECTION_LABEL}>
            {`Active Daemon Plugins (${filteredEntries().length})`}
          </Text>

          {filteredEntries().length === 0 ? (
            <View class="p-4 rounded-lg bg-card border border-border gap-1">
              <Text class="text-foreground text-xs font-medium">
                {allEntries().length === 0
                  ? "No plugin roster received yet"
                  : "No plugins match the current filter"}
              </Text>
              <Text class="text-muted-foreground text-xs">
                Connect to local `kaxd` or an E2E relay machine to inspect loaded providers and plugins.
              </Text>
            </View>
          ) : (
            filteredEntries().map(({ machineId, plugin }) => {
              const tone = lifecycleTone(plugin);
              const contribKinds = Array.from(
                new Set(
                  (plugin.manifest.contributions ?? [])
                    .map((c) => c.kind)
                    .filter((k): k is string => Boolean(k)),
                ),
              );
              return (
                <View
                  testID={`plugin-store-card-${plugin.manifest.id}`}
                  class="p-3.5 rounded-lg bg-card border border-border gap-1.5"
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-2 flex-1">
                      <Text class="text-foreground text-sm font-semibold truncate">
                        {plugin.manifest.name || plugin.manifest.id}
                      </Text>
                      <Text class="text-muted-foreground text-[11px] font-mono">
                        {`v${plugin.manifest.version}`}
                      </Text>
                    </View>
                    <View class={`px-2 py-0.5 rounded ${tone.bg}`}>
                      <Text class={`text-[11px] font-medium ${tone.text}`}>
                        {plugin.enabled ? plugin.lifecycleState || "enabled" : "disabled"}
                      </Text>
                    </View>
                  </View>

                  {plugin.manifest.description ? (
                    <Text class="text-muted-foreground text-xs">{plugin.manifest.description}</Text>
                  ) : null}

                  <View class="flex-row flex-wrap items-center gap-1.5 pt-0.5">
                    <View class="px-1.5 py-0.5 rounded bg-muted">
                      <Text class="text-muted-foreground text-[11px] font-mono">
                        {plugin.manifest.id}
                      </Text>
                    </View>
                    <View class="px-1.5 py-0.5 rounded bg-accent">
                      <Text class="text-muted-foreground text-[11px]">
                        {store.machineDisplayName(machineId)}
                      </Text>
                    </View>
                    {contribKinds.map((kind) => (
                      <View class="px-1.5 py-0.5 rounded bg-accent">
                        <Text class="text-primary-ink text-[11px]">{kind}</Text>
                      </View>
                    ))}
                  </View>

                  {plugin.blocked && plugin.blocked.length > 0 ? (
                    <Text class="text-destructive text-xs">
                      {`Blocked: ${plugin.blocked.join(", ")}`}
                    </Text>
                  ) : null}
                </View>
              );
            })
          )}
        </View>

        {/* Native UI Packages (.nshpkg) */}
        <View class="gap-2 pt-3 border-t border-divider">
          <Text class={SECTION_LABEL}>Native UI Packages (.nshpkg) & Local Disk Inventory</Text>
          <View class="p-3.5 rounded-lg bg-card border border-border gap-2">
            <Text class={EYEBROW}>{inventory().pluginsDir || "~/.kax/plugins"}</Text>
            {inventory().daemonPackages.length === 0 && inventory().nshPackages.length === 0 ? (
              <Text class="text-muted-foreground text-xs">
                No local plugin packages found on disk yet. Place daemon plugins or signed `.nshpkg`
                UI bundles here (`nsh publish` / `nsh verify`).
              </Text>
            ) : (
              <View class="gap-1.5">
                {inventory().daemonPackages.map((pkg) => (
                  <View class="p-2 rounded-md bg-background flex-row items-center justify-between gap-2">
                    <View class="flex-1">
                      <Text class="text-foreground text-xs font-medium truncate">
                        {`${pkg.name} (${pkg.id} v${pkg.version})`}
                      </Text>
                      <Text class="text-muted-foreground text-[11px] font-mono truncate">
                        {pkg.path}
                      </Text>
                    </View>
                    <View
                      class={
                        pkg.hasNativeUiPackage
                          ? "px-2 py-0.5 rounded bg-ok/15"
                          : "px-2 py-0.5 rounded bg-muted"
                      }
                    >
                      <Text
                        class={
                          pkg.hasNativeUiPackage
                            ? "text-ok text-[11px] font-medium"
                            : "text-muted-foreground text-[11px]"
                        }
                      >
                        {pkg.hasNativeUiPackage ? ".nshpkg UI" : "Headless"}
                      </Text>
                    </View>
                  </View>
                ))}
                {inventory().nshPackages.map((pkg) => (
                  <View class="p-2 rounded-md bg-accent flex-row items-center justify-between gap-2">
                    <Text class="text-primary-ink text-xs font-mono truncate flex-1">
                      {pkg.fileName}
                    </Text>
                    <Text class="text-muted-foreground text-[11px] font-mono">
                      {formatBytes(pkg.bytes)}
                    </Text>
                  </View>
                ))}
              </View>
            )}
          </View>
        </View>
      </View>
    </Scroll>
  );
}
