import { openUrl, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Switch } from "nsh/base";
import {
  checkForUpdate,
  downloadUpdate,
  installAndRestart,
  shellInfo,
  type AppUpdate,
} from "nsh/updater";
import type { KaxStore } from "../store";
import { KAX_THEME_LIST } from "../theme";
import type { DiffLayoutPreference, SettingsSection, ThemePreference } from "../types";
import { Icon, type IconName } from "../ui/icons";
import {
  ICON_BTN_24,
  navRowClass,
  SECTION_LABEL,
  SETTINGS_DIALOG_SIZE,
} from "../ui/tokens";

const SECTIONS: { id: SettingsSection; label: string; icon: IconName }[] = [
  { id: "appearance", label: "Appearance", icon: "sliders" },
  { id: "notifications", label: "Notifications", icon: "bell" },
  { id: "keybindings", label: "Keybindings", icon: "key" },
  { id: "account", label: "Account", icon: "user" },
  { id: "experiments", label: "Experiments", icon: "flask" },
  { id: "about", label: "About", icon: "info" },
];

const THEME_OPTIONS: { id: ThemePreference; label: string }[] = [
  { id: "system", label: "System" },
  { id: "dark", label: "Dark" },
  { id: "light", label: "Light" },
];

const DIFF_LAYOUT_OPTIONS: { id: DiffLayoutPreference; label: string }[] = [
  { id: "split", label: "Split" },
  { id: "unified", label: "Unified" },
];

const KEYBINDINGS_LIST: { action: string; chord: string }[] = [
  { action: "Command Palette", chord: "Mod+K" },
  { action: "New Chat", chord: "Mod+N" },
  { action: "Global Search", chord: "Mod+Shift+F" },
  { action: "Toggle Sidebar", chord: "Mod+B" },
  { action: "Open Live Terminal", chord: "Mod+J" },
  { action: "Open Git Diff", chord: "Mod+G" },
  { action: "Split Reference Pane", chord: "Mod+\\" },
  { action: "Save Active File", chord: "Mod+S" },
  { action: "Refresh Connections", chord: "Mod+R" },
  { action: "Plugins & Extensions", chord: "Mod+Shift+P" },
  { action: "App Settings", chord: "Mod+," },
];

/**
 * Dual-pane 820×560 App Settings dialog mirroring `packages/client/src/components/SettingsModal.tsx`
 * (`w-44 bg-accent` navigation rail on left + breadcrumb header & scrollable body on right).
 */
export function SettingsModal(props: { store: KaxStore }) {
  const { store } = props;
  const updateStatus = signal<string | null>(null);
  const checkingUpdate = signal<boolean>(false);
  const availableUpdate = signal<AppUpdate | null>(null);

  const runtimeShell = (() => {
    try {
      return shellInfo();
    } catch {
      return { version: null, build: null, nshVersion: "dev", packages: false };
    }
  })();

  const activeSection = () => store.settingsSection();
  const activeLabel = () =>
    SECTIONS.find((s) => s.id === activeSection())?.label ?? "Appearance";

  async function runUpdateCheck() {
    checkingUpdate.set(true);
    updateStatus.set("Checking for updates...");
    availableUpdate.set(null);
    try {
      const found = await checkForUpdate();
      if (!found) {
        updateStatus.set(
          runtimeShell.version
            ? `Up to date (v${runtimeShell.version})`
            : "Development run — automatic updates activate in packaged builds.",
        );
      } else {
        availableUpdate.set(found);
        updateStatus.set(`Update available: v${found.version}`);
      }
    } catch (err) {
      updateStatus.set(err instanceof Error ? err.message : String(err));
    } finally {
      checkingUpdate.set(false);
    }
  }

  async function installAvailableUpdate() {
    const upd = availableUpdate();
    if (!upd) return;
    if (!upd.canInstall) {
      void openUrl(upd.url);
      return;
    }
    checkingUpdate.set(true);
    updateStatus.set("Downloading update...");
    try {
      await downloadUpdate((p) => {
        if (p.total && p.total > 0) {
          const pct = Math.min(100, Math.round((p.received / p.total) * 100));
          updateStatus.set(`Downloading update (${pct}%)...`);
        }
      });
      updateStatus.set("Installing and restarting...");
      await installAndRestart();
    } catch (err) {
      updateStatus.set(err instanceof Error ? err.message : String(err));
    } finally {
      checkingUpdate.set(false);
    }
  }

  return (
    <Dialog
      testID="settings-dialog"
      open={store.settingsOpen()}
      animation="fade"
      accessibilityLabel="Kax Settings"
      backdropClass="bg-black/50"
      class={`${SETTINGS_DIALOG_SIZE} rounded-lg border border-border bg-background shadow-lg overflow-hidden flex-row`}
      onOpenChange={(e) => store.settingsOpen.set(e.open)}
    >
      {/* 176px (w-44) Left Settings Rail (`bg-accent`, matching SettingsModal.tsx) */}
      <View class="w-44 bg-accent p-2 flex-col gap-0.5 border-r border-divider">
        <View class="px-2 pt-1 pb-2">
          <Text class="text-foreground text-sm font-semibold">Settings</Text>
        </View>
        {SECTIONS.map((s) => (
          <Button
            testID={`settings-nav-${s.id}`}
            class={navRowClass(activeSection() === s.id)}
            onPress={() => store.settingsSection.set(s.id)}
          >
            <Icon
              name={s.icon}
              size={14}
              tone={activeSection() === s.id ? "foreground" : "muted"}
            />
            <Text
              class={
                activeSection() === s.id
                  ? "text-foreground text-xs font-semibold"
                  : "text-muted-foreground text-xs"
              }
            >
              {s.label}
            </Text>
          </Button>
        ))}

        <View class="flex-1" />

        <Button
          testID="settings-reset-btn"
          class="px-2 py-1.5 rounded-md hover:bg-row-hover items-start"
          onPress={() => store.resetSettings()}
        >
          <Text class="text-muted-foreground text-xs">Reset to Defaults</Text>
        </Button>
      </View>

      {/* Right Content Pane */}
      <View class="flex-1 flex-col bg-background">
        <View class="h-11 px-4 border-b border-divider flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1.5">
            <Text class="text-muted-foreground text-sm">Settings</Text>
            <Text class="text-muted-foreground text-sm">/</Text>
            <Text testID="settings-section-title" class="text-foreground text-sm font-medium">
              {activeLabel()}
            </Text>
          </View>
          <Button
            testID="settings-close-btn"
            class={ICON_BTN_24}
            onPress={() => store.settingsOpen.set(false)}
          >
            <Icon name="x" size={14} tone="muted" />
          </Button>
        </View>

        <Scroll class="flex-1" contentClass="p-4 gap-4">
          {activeSection() === "appearance" ? (
            <View class="gap-4">
              <View class="gap-2">
                <Text class={SECTION_LABEL}>APPEARANCE</Text>
                <View class="p-3.5 rounded-md bg-card border border-border gap-3">
                  <View class="flex-row items-center justify-between gap-3">
                    <View class="flex-1">
                      <Text class="text-foreground text-xs font-medium">Color Scheme</Text>
                      <Text class="text-muted-foreground text-[11px]">
                        Follow OS appearance or lock Dark / Light mode
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-1">
                      {THEME_OPTIONS.map((opt) => (
                        <Button
                          testID={`settings-theme-${opt.id}`}
                          class={
                            store.settings().theme === opt.id
                              ? "px-2.5 py-1 rounded-md bg-primary"
                              : "px-2.5 py-1 rounded-md bg-muted hover:bg-row-hover"
                          }
                          onPress={() => store.updateSettings({ theme: opt.id })}
                        >
                          <Text
                            class={
                              store.settings().theme === opt.id
                                ? "text-primary-foreground text-xs font-medium"
                                : "text-foreground text-xs"
                            }
                          >
                            {opt.label}
                          </Text>
                        </Button>
                      ))}
                    </View>
                  </View>

                  <View class="h-[1px] bg-divider" />

                  <View class="gap-2">
                    <View>
                      <Text class="text-foreground text-xs font-medium">Theme Palette</Text>
                      <Text class="text-muted-foreground text-[11px]">
                        Built-in Kax palettes mirrored 1:1 from the Tauri desktop client
                      </Text>
                    </View>
                    <View class="flex-row flex-wrap gap-2">
                      {KAX_THEME_LIST.map((preset) => {
                        const selected = store.settings().themePreset === preset.id;
                        const dark = preset.theme.cssVars.dark ?? {};
                        return (
                          <Button
                            testID={`settings-preset-${preset.id}`}
                            class={
                              selected
                                ? "px-3 py-2 rounded-lg bg-accent border border-ring flex-row items-center gap-2"
                                : "px-3 py-2 rounded-lg bg-background border border-border hover:bg-accent flex-row items-center gap-2"
                            }
                            onPress={() => store.updateSettings({ themePreset: preset.id })}
                          >
                            <View class="flex-row items-center gap-1">
                              <View
                                class="w-3 h-3 rounded-full border border-border"
                                style={{ backgroundColor: String(dark.background || "#131d20") }}
                              />
                              <View
                                class="w-3 h-3 rounded-full border border-border"
                                style={{ backgroundColor: String(dark.primary || "#80eaff") }}
                              />
                            </View>
                            <Text
                              class={
                                selected
                                  ? "text-foreground text-xs font-semibold"
                                  : "text-foreground text-xs"
                              }
                            >
                              {preset.name}
                            </Text>
                          </Button>
                        );
                      })}
                    </View>
                  </View>
                </View>
              </View>

              <View class="gap-2">
                <Text class={SECTION_LABEL}>EDITOR & DIFF</Text>
                <View class="p-3.5 rounded-md bg-card border border-border gap-3">
                  <View class="flex-row items-center justify-between gap-3">
                    <View class="flex-1">
                      <Text class="text-foreground text-xs font-medium">Editor Font Size</Text>
                      <Text class="text-muted-foreground text-[11px]">
                        Applies to native Editor, DiffView, and Terminal
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-1.5">
                      <Button
                        testID="settings-font-dec"
                        class="px-2.5 py-1 rounded-md bg-muted hover:bg-row-hover"
                        onPress={() =>
                          store.updateSettings({
                            editorFontSize: store.settings().editorFontSize - 1,
                          })
                        }
                      >
                        <Text class="text-foreground text-xs font-mono">-</Text>
                      </Button>
                      <Text
                        testID="settings-font-value"
                        class="text-foreground text-xs font-mono w-9 text-center"
                      >
                        {`${store.settings().editorFontSize}px`}
                      </Text>
                      <Button
                        testID="settings-font-inc"
                        class="px-2.5 py-1 rounded-md bg-muted hover:bg-row-hover"
                        onPress={() =>
                          store.updateSettings({
                            editorFontSize: store.settings().editorFontSize + 1,
                          })
                        }
                      >
                        <Text class="text-foreground text-xs font-mono">+</Text>
                      </Button>
                    </View>
                  </View>

                  <View class="h-[1px] bg-divider" />

                  <View class="flex-row items-center justify-between gap-3">
                    <View class="flex-1">
                      <Text class="text-foreground text-xs font-medium">Soft Wrap Lines</Text>
                      <Text class="text-muted-foreground text-[11px]">
                        Wrap long lines inside the native code editor
                      </Text>
                    </View>
                    <Switch
                      testID="settings-softwrap-switch"
                      checked={store.settings().editorSoftWrap}
                      accessibilityLabel="Soft Wrap Lines"
                      trackClass="w-10 h-5 rounded-full bg-muted checked:bg-primary p-0.5 justify-center"
                      thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-5"
                      onChange={(e) => store.updateSettings({ editorSoftWrap: e.checked })}
                    />
                  </View>

                  <View class="h-[1px] bg-divider" />

                  <View class="flex-row items-center justify-between gap-3">
                    <View class="flex-1">
                      <Text class="text-foreground text-xs font-medium">Default Diff Layout</Text>
                      <Text class="text-muted-foreground text-[11px]">
                        Initial layout when opening Git diffs
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-1">
                      {DIFF_LAYOUT_OPTIONS.map((opt) => (
                        <Button
                          testID={`settings-diff-${opt.id}`}
                          class={
                            store.settings().defaultDiffLayout === opt.id
                              ? "px-2.5 py-1 rounded-md bg-primary"
                              : "px-2.5 py-1 rounded-md bg-muted hover:bg-row-hover"
                          }
                          onPress={() => store.updateSettings({ defaultDiffLayout: opt.id })}
                        >
                          <Text
                            class={
                              store.settings().defaultDiffLayout === opt.id
                                ? "text-primary-foreground text-xs font-medium"
                                : "text-foreground text-xs"
                            }
                          >
                            {opt.label}
                          </Text>
                        </Button>
                      ))}
                    </View>
                  </View>
                </View>
              </View>
            </View>
          ) : activeSection() === "notifications" ? (
            <View class="gap-3">
              <Text class={SECTION_LABEL}>NOTIFICATIONS</Text>
              <View class="p-3.5 rounded-md bg-card border border-border gap-3">
                <View class="flex-row items-center justify-between gap-3">
                  <View class="flex-1">
                    <Text class="text-foreground text-xs font-medium">Approval Alerts</Text>
                    <Text class="text-muted-foreground text-[11px]">
                      Send an OS notification and Dock/Taskbar badge count when an agent waits for approval
                    </Text>
                  </View>
                  <Switch
                    testID="settings-notifications-switch"
                    checked={store.settings().notificationsEnabled}
                    accessibilityLabel="Approval Alerts"
                    trackClass="w-10 h-5 rounded-full bg-muted checked:bg-primary p-0.5 justify-center"
                    thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-5"
                    onChange={(e) => store.updateSettings({ notificationsEnabled: e.checked })}
                  />
                </View>

                <View class="h-[1px] bg-divider" />

                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-muted-foreground text-xs">
                    {`OS permission: ${store.notificationPermission()}`}
                  </Text>
                  {store.notificationPermission() === "default" ? (
                    <Button
                      testID="settings-request-notif-btn"
                      class="px-2.5 py-1 rounded-md bg-accent hover:bg-row-selected"
                      onPress={() => void store.requestNotificationPermission()}
                    >
                      <Text class="text-foreground text-xs">Request Permission</Text>
                    </Button>
                  ) : null}
                </View>
              </View>
            </View>
          ) : activeSection() === "keybindings" ? (
            <View class="gap-3">
              <Text class={SECTION_LABEL}>KEYBOARD SHORTCUTS</Text>
              <View class="rounded-md bg-card border border-border overflow-hidden">
                {KEYBINDINGS_LIST.map((item, idx) => (
                  <View
                    class={
                      idx > 0
                        ? "px-3.5 py-2 border-t border-divider flex-row items-center justify-between gap-2"
                        : "px-3.5 py-2 flex-row items-center justify-between gap-2"
                    }
                  >
                    <Text class="text-foreground text-xs">{item.action}</Text>
                    <View class="px-2 py-0.5 rounded bg-muted">
                      <Text class="text-muted-foreground text-[11px] font-mono">
                        {item.chord}
                      </Text>
                    </View>
                  </View>
                ))}
              </View>
            </View>
          ) : activeSection() === "account" ? (
            <View class="gap-3">
              <Text class={SECTION_LABEL}>E2E RELAY ACCOUNTS</Text>
              {store.relayAccounts().length === 0 ? (
                <View class="p-4 rounded-md bg-card border border-border gap-1">
                  <Text class="text-foreground text-xs font-medium">No enrolled accounts</Text>
                  <Text class="text-muted-foreground text-xs">
                    Run `kax login &lt;relay-url&gt;` in your terminal to enroll an Ed25519 identity in ~/.kax/accounts. Private keys stay in Rust and the OS vault.
                  </Text>
                </View>
              ) : (
                store.relayAccounts().map((acc) => (
                  <View class="p-3.5 rounded-md bg-card border border-border flex-row items-center justify-between gap-3">
                    <View class="flex-1 gap-0.5">
                      <Text class="text-foreground text-xs font-semibold">
                        {acc.displayName || acc.accountId}
                      </Text>
                      <Text class="text-muted-foreground text-[11px] font-mono">
                        {acc.relayUrl}
                      </Text>
                    </View>
                    <Button
                      class="px-3 py-1 rounded-md bg-primary hover:bg-primary/90"
                      disabled={acc.signedOut}
                      onPress={() => void store.connectRelay(acc.accountId)}
                    >
                      <Text class="text-primary-foreground text-xs font-medium">
                        {acc.signedOut ? "Signed out" : "Connect"}
                      </Text>
                    </Button>
                  </View>
                ))
              )}
            </View>
          ) : activeSection() === "experiments" ? (
            <View class="gap-3">
              <Text class={SECTION_LABEL}>WORKSPACE BEHAVIOR</Text>
              <View class="p-3.5 rounded-md bg-card border border-border gap-3">
                <View class="flex-row items-center justify-between gap-3">
                  <View class="flex-1">
                    <Text class="text-foreground text-xs font-medium">
                      Show Summary Card on Open
                    </Text>
                    <Text class="text-muted-foreground text-[11px]">
                      Open the 288px Summary Card automatically (pinned at &gt;= 1144px, overlay when narrow)
                    </Text>
                  </View>
                  <Switch
                    checked={store.settings().summaryCardDefaultOpen}
                    accessibilityLabel="Show Summary Card on Open"
                    trackClass="w-10 h-5 rounded-full bg-muted checked:bg-primary p-0.5 justify-center"
                    thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-5"
                    onChange={(e) => {
                      store.updateSettings({ summaryCardDefaultOpen: e.checked });
                      store.summaryOpen.set(e.checked);
                    }}
                  />
                </View>

                <View class="h-[1px] bg-divider" />

                <View class="flex-row items-center justify-between gap-3">
                  <View class="flex-1">
                    <Text class="text-foreground text-xs font-medium">
                      Auto-Register Discovered Folders
                    </Text>
                    <Text class="text-muted-foreground text-[11px]">
                      Add working directories from local chats into the Projects list
                    </Text>
                  </View>
                  <Switch
                    checked={store.settings().autoRegisterFolders}
                    accessibilityLabel="Auto-Register Discovered Folders"
                    trackClass="w-10 h-5 rounded-full bg-muted checked:bg-primary p-0.5 justify-center"
                    thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-5"
                    onChange={(e) => store.updateSettings({ autoRegisterFolders: e.checked })}
                  />
                </View>
              </View>
            </View>
          ) : (
            <View class="gap-3">
              <Text class={SECTION_LABEL}>ABOUT KAX</Text>
              <View class="p-3.5 rounded-md bg-card border border-border gap-2.5">
                <View class="flex-row items-center justify-between gap-2">
                  <View class="flex-1 gap-0.5">
                    <Text class="text-foreground text-sm font-semibold">
                      {runtimeShell.version ? `Kax v${runtimeShell.version}` : "Kax"}
                    </Text>
                    <Text class="text-muted-foreground text-xs">
                      {runtimeShell.version
                        ? `Build ${runtimeShell.build ?? 1}`
                        : "Development build"}
                    </Text>
                    <Text class="text-muted-foreground text-xs">
                      {store.daemonInfo()?.kaxVersion
                        ? `Local engine v${store.daemonInfo()?.kaxVersion}`
                        : "Local engine disconnected"}
                    </Text>
                  </View>
                  <Button
                    testID="settings-check-updates-btn"
                    class="px-3 py-1.5 rounded-md bg-accent hover:bg-row-selected disabled:opacity-40"
                    disabled={checkingUpdate()}
                    onPress={() => void runUpdateCheck()}
                  >
                    <Text class="text-foreground text-xs font-medium">Check for Updates</Text>
                  </Button>
                </View>

                {updateStatus() ? (
                  <Text class="text-muted-foreground text-xs">{updateStatus()}</Text>
                ) : null}

                {availableUpdate() ? (
                  <Button
                    class="px-3 py-1.5 rounded-md bg-primary hover:bg-primary/90 items-center"
                    onPress={() => void installAvailableUpdate()}
                  >
                    <Text class="text-primary-foreground text-xs font-medium">
                      {availableUpdate()!.canInstall
                        ? `Install v${availableUpdate()!.version} & Restart`
                        : `Download v${availableUpdate()!.version}`}
                    </Text>
                  </Button>
                ) : null}
              </View>
            </View>
          )}
        </Scroll>
      </View>
    </Dialog>
  );
}
