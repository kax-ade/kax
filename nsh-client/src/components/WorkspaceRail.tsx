import { Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";

function machineInitials(name: string): string {
  const parts = name.trim().split(/[\s\-_]+/).filter(Boolean);
  if (parts.length === 0) return "M";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

/**
 * 60px far-left Workspace Rail mirroring `packages/client/src/components/WorkspaceRail.tsx`:
 * Local machine button, remote machine/workspace stack, `+` Fleet button,
 * and bottom Notification badge, Command Palette, Plugins, and Settings buttons.
 */
export function WorkspaceRail(props: { store: KaxStore }) {
  const { store } = props;

  const isLocalSelected = () =>
    store.machineFilter() === "all" || store.machineFilter() === "local";

  return (
    <View
      testID="workspace-rail"
      class="w-[60px] bg-background border-r border-divider py-2 flex-col items-center justify-between"
    >
      {/* Top: Local + Remote machine avatars */}
      <View class="w-full flex-col items-center gap-1.5 flex-1">
        <Button
          testID="rail-local-btn"
          class={
            isLocalSelected()
              ? "w-10 h-10 rounded-xl bg-primary items-center justify-center"
              : "w-10 h-10 rounded-xl bg-card hover:bg-row-hover items-center justify-center"
          }
          onPress={() => {
            store.machineFilter.set("all");
            store.sidebarTab.set("sessions");
          }}
        >
          <Icon
            name="monitor"
            size={16}
            tone={isLocalSelected() ? "primaryFg" : "foreground"}
          />
        </Button>

        <View class="w-7 h-[1px] bg-divider my-0.5" />

        <Scroll class="flex-1 w-full" contentClass="items-center gap-1.5 py-0.5">
          {store.remoteMachines().map((machine) => {
            const active = () => store.machineFilter() === machine.machineId;
            return (
              <Button
                testID={`rail-machine-${machine.machineId}`}
                class={
                  active()
                    ? "w-10 h-10 rounded-xl bg-primary items-center justify-center"
                    : "w-10 h-10 rounded-xl bg-card hover:bg-row-hover items-center justify-center"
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
                ? "w-10 h-10 rounded-xl bg-row-selected items-center justify-center"
                : "w-10 h-10 rounded-xl hover:bg-row-hover items-center justify-center"
            }
            onPress={() => {
              store.reloadRelayAccounts();
              store.sidebarTab.set("fleet");
            }}
          >
            <Icon name="plus" size={16} tone="muted" />
          </Button>
        </Scroll>
      </View>

      {/* Bottom: Approvals inbox, Command Palette, Plugins, Settings */}
      <View class="w-full flex-col items-center gap-1 pt-2 border-t border-divider">
        {store.totalPendingApprovals() > 0 ? (
          <Button
            testID="rail-approvals-btn"
            class="w-10 h-9 rounded-lg bg-warn/15 items-center justify-center flex-row gap-1"
            onPress={() => {
              const entry = Object.entries(store.transcripts()).find(
                ([, st]) => st.approvals.length > 0,
              );
              if (entry) store.selectSession(entry[0]);
            }}
          >
            <Icon name="bell" size={14} tone="warn" />
            <Text class="text-warn text-[11px] font-bold">
              {`${store.totalPendingApprovals()}`}
            </Text>
          </Button>
        ) : null}

        <Button
          testID="rail-palette-btn"
          class="w-10 h-9 rounded-lg hover:bg-row-hover items-center justify-center"
          onPress={() => store.commandPaletteOpen.set(true)}
        >
          <Icon name="command" size={15} tone="muted" />
        </Button>
        <Button
          testID="rail-plugins-btn"
          class={
            store.activeWorkspacePage() === "plugins"
              ? "w-10 h-9 rounded-lg bg-row-selected items-center justify-center"
              : "w-10 h-9 rounded-lg hover:bg-row-hover items-center justify-center"
          }
          onPress={() => store.openWorkspacePage("plugins")}
        >
          <Icon
            name="plug"
            size={15}
            tone={store.activeWorkspacePage() === "plugins" ? "foreground" : "muted"}
          />
        </Button>
        <Button
          testID="rail-settings-btn"
          class={
            store.settingsOpen()
              ? "w-10 h-9 rounded-lg bg-row-selected items-center justify-center"
              : "w-10 h-9 rounded-lg hover:bg-row-hover items-center justify-center"
          }
          onPress={() => store.openSettings("appearance")}
        >
          <Icon
            name="settings"
            size={15}
            tone={store.settingsOpen() ? "foreground" : "muted"}
          />
        </Button>
      </View>
    </View>
  );
}
