import { Scroll, Text, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import type { KaxStore } from "../store";
import type { MachineSettingsSection } from "../types";
import { Icon, type IconName } from "../ui/icons";
import { ProviderIcon, providerLabel } from "../ui/ProviderIcon";
import { settingsFrame, SettingsSectionPicker } from "./SettingsSectionPicker";
import {
  EYEBROW,
  ICON_BTN_24,
  navRowClass,
  SECTION_LABEL,
  SETTINGS_DIALOG_SIZE,
} from "../ui/tokens";

const MACHINE_NAV: {
  group: string;
  items: { id: MachineSettingsSection; label: string; icon: IconName }[];
}[] = [
  {
    group: "Machine",
    items: [
      { id: "general", label: "General", icon: "monitor" },
      { id: "daemon", label: "Daemon", icon: "cpu" },
      { id: "permissions", label: "Permissions", icon: "shield" },
    ],
  },
  {
    group: "Runtime",
    items: [
      { id: "providers", label: "Providers & Models", icon: "sliders" },
      { id: "plugins", label: "Plugins", icon: "plug" },
    ],
  },
];

/**
 * Dual-pane 820×560 Machine Settings dialog mirroring
 * `packages/client/src/components/machine/MachineSettingsDialog.tsx` + `MachineSettingsPage.tsx`.
 */
export function MachineSettingsDialog(props: { store: KaxStore }) {
  const { store } = props;
  const req = () => store.machineSettingsTarget();
  const frame = settingsFrame();

  function setSection(section: MachineSettingsSection) {
    const cur = req();
    if (!cur) return;
    if (section === "plugins") store.refreshPlugins();
    store.machineSettingsTarget.set({ ...cur, section });
  }

  const isLocal = () => {
    const r = req();
    if (!r) return true;
    return r.machineId === "local" || r.machineId === store.daemonInfo()?.machineId;
  };

  const machinePluginsList = () => {
    const r = req();
    if (!r) return [];
    return (
      store.machinePlugins()[r.machineId] ??
      (isLocal() ? store.machinePlugins()["local"] ?? [] : [])
    );
  };

  return (
    <Dialog
      testID="machine-settings-dialog"
      open={req() !== null}
      animation="fade"
      accessibilityLabel="Machine Settings"
      backdropClass="bg-black/50"
      class={`${SETTINGS_DIALOG_SIZE} rounded-lg border border-border bg-background shadow-lg overflow-hidden flex-col`}
      onOpenChange={(e) => {
        if (!e.open) store.closeMachineSettings();
      }}
    >
      {/* Top Bar matching MachineSettingsDialog.tsx */}
      <View testID="machine-settings-header" class="h-11 px-4 border-b border-divider flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2">
          <Icon name="monitor" size={14} tone="muted" />
          <Text testID="machine-settings-title" class="text-foreground text-sm font-semibold">
            {req() ? `${req()!.machineName} · Machine settings` : "Machine settings"}
          </Text>
        </View>
        <Button
          testID="machine-settings-close-btn"
          class={ICON_BTN_24}
          onPress={() => store.closeMachineSettings()}
        >
          <Icon name="x" size={14} tone="muted" />
        </Button>
      </View>

      {/* Dual-Pane Body */}
      <View class="flex-1 flex-row" onLayout={e=>frame.measure(e.bounds.size.width)}>
        {!frame.compact() ? <View testID="machine-settings-rail" class="w-44 bg-accent p-2 border-r border-divider gap-3">
          {MACHINE_NAV.map((group) => (
            <View class="gap-0.5">
              <Text class={`px-2 py-1 ${EYEBROW}`}>{group.group}</Text>
              {group.items.map((item) => (
                <Button
                  testID={`machine-nav-${item.id}`}
                  class={navRowClass(req()?.section === item.id)}
                  onPress={() => setSection(item.id)}
                >
                  <Icon
                    name={item.icon}
                    size={14}
                    tone={req()?.section === item.id ? "foreground" : "muted"}
                  />
                  <Text
                    class={
                      req()?.section === item.id
                        ? "text-foreground text-xs font-semibold"
                        : "text-muted-foreground text-xs"
                    }
                  >
                    {item.label}
                  </Text>
                </Button>
              ))}
            </View>
          ))}
        </View> : null}
        <View class="flex-1 min-w-0 bg-background">
        <View class="flex-row px-4 py-2 items-center">
          {frame.compact() ? <SettingsSectionPicker id="machine" label="Machine settings" value={req()?.section ?? "general"}
            choices={MACHINE_NAV.flatMap(g=>g.items.map(i=>({...i,select:()=>setSection(i.id)})))}/> :
            <Text class="text-sm font-medium text-foreground">{MACHINE_NAV.flatMap(g=>g.items).find(i=>i.id===(req()?.section ?? "general"))?.label}</Text>}
        </View>
        <Scroll class="flex-1 bg-background" contentClass="p-4 gap-4">
          {req()?.section === "general" ? (
            <View class="gap-3">
              <Text class={SECTION_LABEL}>MACHINE IDENTITY</Text>
              <View class="p-3.5 rounded-md bg-card border border-border gap-2">
                <View class="flex-row items-center justify-between">
                  <Text class="text-muted-foreground text-xs">Display Name</Text>
                  <Text class="text-foreground text-xs font-medium">
                    {req()?.machineName || "Local"}
                  </Text>
                </View>
                <View class="flex-row items-center justify-between">
                  <Text class="text-muted-foreground text-xs">Machine ID</Text>
                  <Text class="text-foreground text-xs font-mono">
                    {req()?.machineId || "local"}
                  </Text>
                </View>
                <View class="flex-row items-center justify-between">
                  <Text class="text-muted-foreground text-xs">Transport</Text>
                  <Text class="text-foreground text-xs">
                    {isLocal() ? "Local Loopback WebSocket (CDR1)" : "E2E Encrypted Relay"}
                  </Text>
                </View>
                {isLocal() ? (
                  <View class="flex-row items-center justify-between">
                    <Text class="text-muted-foreground text-xs">State Directory</Text>
                    <Text class="text-foreground text-xs font-mono truncate">
                      {store.lockSummary()?.stateDir || "~/.kax"}
                    </Text>
                  </View>
                ) : null}
              </View>
            </View>
          ) : req()?.section === "daemon" ? (
            <View class="gap-3">
              <Text class={SECTION_LABEL}>DAEMON ENGINE</Text>
              <View class="p-3.5 rounded-md bg-card border border-border gap-2.5">
                <View class="flex-row items-center justify-between">
                  <Text class="text-muted-foreground text-xs">Connection State</Text>
                  <View
                    class={
                      store.connectionState() === "connected"
                        ? "px-2 py-0.5 rounded bg-ok/15"
                        : "px-2 py-0.5 rounded bg-muted"
                    }
                  >
                    <Text
                      class={
                        store.connectionState() === "connected"
                          ? "text-ok text-[11px] font-medium"
                          : "text-muted-foreground text-[11px]"
                      }
                    >
                      {isLocal() ? store.connectionState() : store.relayState()}
                    </Text>
                  </View>
                </View>
                {isLocal() ? (
                  <>
                    <View class="flex-row items-center justify-between">
                      <Text class="text-muted-foreground text-xs">Version</Text>
                      <Text class="text-foreground text-xs font-mono">
                        {store.daemonInfo()?.kaxVersion || "unknown"}
                      </Text>
                    </View>
                    <View class="flex-row items-center justify-between">
                      <Text class="text-muted-foreground text-xs">Endpoint</Text>
                      <Text class="text-foreground text-xs font-mono">
                        {store.daemonUrl() || `port ${store.lockSummary()?.port || 7878}`}
                      </Text>
                    </View>
                    <View class="flex-row items-center justify-between">
                      <Text class="text-muted-foreground text-xs">PID</Text>
                      <Text class="text-foreground text-xs font-mono">
                        {store.daemonInfo()?.pid ?? store.lockSummary()?.pid ?? "—"}
                      </Text>
                    </View>
                  </>
                ) : null}

                <View class="flex-row items-center gap-2 pt-1">
                  <Button
                    class="px-3 py-1.5 rounded-md bg-primary hover:bg-primary/90"
                    onPress={() => store.refresh()}
                  >
                    <Text class="text-primary-foreground text-xs font-medium">Refresh Engine</Text>
                  </Button>
                  {isLocal() && store.connectionState() === "connected" ? (
                    <Button
                      class="px-3 py-1.5 rounded-md bg-destructive/15"
                      onPress={() => void store.disconnect()}
                    >
                      <Text class="text-destructive text-xs font-medium">Disconnect</Text>
                    </Button>
                  ) : null}
                </View>
              </View>
            </View>
          ) : req()?.section === "providers" ? (
            <View class="gap-3">
              <Text class={SECTION_LABEL}>DETECTED AGENT PROVIDERS & MODELS</Text>
              <View class="p-3.5 rounded-md bg-card border border-border gap-2">
                <Text class="text-muted-foreground text-xs">
                  Models advertised by `machine.models.read` for the active vendor:
                </Text>
                {store.activeVendorModels().map((m) => (
                  <View class="py-1.5 border-t border-divider flex-row items-center justify-between gap-2">
                    <View class="flex-1">
                      <Text class="text-foreground text-xs font-medium">{m.label}</Text>
                      <Text class="text-muted-foreground text-[11px] font-mono">{m.id}</Text>
                    </View>
                    <View class="px-1.5 py-0.5 rounded bg-accent flex-row items-center gap-1.5">
                      <ProviderIcon vendor={m.vendor} />
                      <Text class="text-muted-foreground text-[11px]">{providerLabel(m.vendor)}</Text>
                    </View>
                  </View>
                ))}
              </View>
            </View>
          ) : req()?.section === "permissions" ? (
            <View class="gap-3">
              <Text class={SECTION_LABEL}>DEFAULT PERMISSION POLICY</Text>
              <View class="p-3.5 rounded-md bg-card border border-border gap-2">
                <Text class="text-foreground text-xs font-medium">
                  Default permission mode for new drafts
                </Text>
                <View class="flex-row flex-wrap gap-1.5">
                  {(["ask", "auto", "plan", "bypass"] as const).map((mode) => (
                    <Button
                      class={
                        store.draftPermissionMode() === mode
                          ? "px-2.5 py-1 rounded-md bg-primary"
                          : "px-2.5 py-1 rounded-md bg-muted hover:bg-row-hover"
                      }
                      onPress={() => store.draftPermissionMode.set(mode)}
                    >
                      <Text
                        class={
                          store.draftPermissionMode() === mode
                            ? "text-primary-foreground text-xs font-medium"
                            : "text-foreground text-xs"
                        }
                      >
                        {mode}
                      </Text>
                    </Button>
                  ))}
                </View>
              </View>
            </View>
          ) : (
            <View class="gap-3">
              <View class="flex-row items-center justify-between">
                <Text class={SECTION_LABEL}>
                  {`LOADED PLUGINS (${machinePluginsList().length})`}
                </Text>
                <Button
                  class="px-2.5 py-1 rounded-md bg-accent hover:bg-row-selected"
                  onPress={() => {
                    store.closeMachineSettings();
                    store.openWorkspacePage("plugins");
                  }}
                >
                  <Text class="text-foreground text-xs">Open Plugin Store</Text>
                </Button>
              </View>
              {machinePluginsList().length === 0 ? (
                <Text class="text-muted-foreground text-xs">
                  No plugins reported for this machine yet.
                </Text>
              ) : (
                <View class="gap-1.5">
                  {machinePluginsList().map((p) => (
                    <View class="p-2.5 rounded-md bg-card border border-border flex-row items-center justify-between gap-2">
                      <View class="flex-1">
                        <Text class="text-foreground text-xs font-medium truncate">
                          {p.manifest.name || p.manifest.id}
                        </Text>
                        <Text class="text-muted-foreground text-[11px] font-mono truncate">
                          {`${p.manifest.id} · v${p.manifest.version}`}
                        </Text>
                      </View>
                      <View
                        class={
                          p.enabled
                            ? "px-2 py-0.5 rounded bg-ok/15"
                            : "px-2 py-0.5 rounded bg-muted"
                        }
                      >
                        <Text
                          class={
                            p.enabled
                              ? "text-ok text-[11px] font-medium"
                              : "text-muted-foreground text-[11px]"
                          }
                        >
                          {p.enabled ? p.lifecycleState || "active" : "disabled"}
                        </Text>
                      </View>
                    </View>
                  ))}
                </View>
              )}
            </View>
          )}
        </Scroll>
        </View>
      </View>
    </Dialog>
  );
}
