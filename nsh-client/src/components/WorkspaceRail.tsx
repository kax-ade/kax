import { Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxStore } from "../store";

function machineInitials(name: string): string {
  const parts = name.trim().split(/[\s\-_]+/).filter(Boolean);
  if (parts.length === 0) return "M";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

/**
 * 60px far-left Workspace Rail mirroring `packages/client/src/components/WorkspaceRail.tsx`:
 * Local machine pill, online remote fleet machines, and bottom utility controls
 * (Command Palette, Plugins, Settings) using Kax's borderless wash hover/active states.
 */
export function WorkspaceRail(props: { store: KaxStore }) {
  const { store } = props;

  const isLocalSelected = () =>
    store.machineFilter() === "all" || store.machineFilter() === "local";

  return (
    <View
      testID="workspace-rail"
      class="w-[60px] bg-background border-r border-border/40 py-2.5 flex-col items-center justify-between"
    >
      {/* Top: Local + Remote machine avatars */}
      <View class="w-full flex-col items-center gap-1.5 flex-1">
        <Button
          testID="rail-local-btn"
          class={
            isLocalSelected()
              ? "w-10 h-10 rounded-xl bg-primary items-center justify-center"
              : "w-10 h-10 rounded-xl bg-card hover:bg-accent items-center justify-center"
          }
          onPress={() => {
            store.machineFilter.set("all");
            store.sidebarTab.set("sessions");
          }}
        >
          <Text
            class={
              isLocalSelected()
                ? "text-primary-foreground text-xs font-bold"
                : "text-foreground text-xs font-semibold"
            }
          >
            KX
          </Text>
        </Button>

        <View class="w-7 h-[1px] bg-border/60 my-0.5" />

        <Scroll class="flex-1 w-full" contentClass="items-center gap-1.5 py-0.5">
          {store.remoteMachines().map((machine) => {
            const active = () => store.machineFilter() === machine.machineId;
            return (
              <Button
                testID={`rail-machine-${machine.machineId}`}
                class={
                  active()
                    ? "w-10 h-10 rounded-xl bg-primary items-center justify-center"
                    : "w-10 h-10 rounded-xl bg-card hover:bg-accent items-center justify-center"
                }
                onPress={() => {
                  store.machineFilter.set(machine.machineId);
                  store.sidebarTab.set("sessions");
                }}
              >
                <Text
                  class={
                    active()
                      ? "text-primary-foreground text-[11px] font-bold"
                      : "text-foreground text-[11px] font-semibold"
                  }
                >
                  {machineInitials(machine.name || machine.machineId)}
                </Text>
              </Button>
            );
          })}

          <Button
            testID="rail-fleet-btn"
            class={
              store.sidebarTab() === "fleet"
                ? "w-10 h-10 rounded-xl bg-accent items-center justify-center"
                : "w-10 h-10 rounded-xl hover:bg-accent items-center justify-center"
            }
            onPress={() => {
              store.reloadRelayAccounts();
              store.sidebarTab.set("fleet");
            }}
          >
            <Text class="text-muted-foreground text-sm font-semibold">+</Text>
          </Button>
        </Scroll>
      </View>

      {/* Bottom: Palette, Plugins, Settings */}
      <View class="w-full flex-col items-center gap-1.5 pt-2 border-t border-border/40">
        <Button
          testID="rail-palette-btn"
          class="w-10 h-9 rounded-lg hover:bg-accent items-center justify-center"
          onPress={() => store.commandPaletteOpen.set(true)}
        >
          <Text class="text-muted-foreground text-[11px] font-mono">⌘K</Text>
        </Button>
        <Button
          testID="rail-plugins-btn"
          class="w-10 h-9 rounded-lg hover:bg-accent items-center justify-center"
          onPress={() => {
            store.refreshPlugins();
            store.pluginsOpen.set(true);
          }}
        >
          <Text class="text-muted-foreground text-[11px] font-semibold">
            {store.loadedPluginCount() > 0 ? `P${store.loadedPluginCount()}` : "PL"}
          </Text>
        </Button>
        <Button
          testID="rail-settings-btn"
          class="w-10 h-9 rounded-lg hover:bg-accent items-center justify-center"
          onPress={() => store.settingsOpen.set(true)}
        >
          <Text class="text-muted-foreground text-xs">⚙</Text>
        </Button>
      </View>
    </View>
  );
}
