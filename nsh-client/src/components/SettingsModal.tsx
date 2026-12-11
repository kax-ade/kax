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
import type { DiffLayoutPreference, ThemePreference } from "../types";

const THEME_OPTIONS: { id: ThemePreference; label: string }[] = [
  { id: "system", label: "System" },
  { id: "dark", label: "Dark" },
  { id: "light", label: "Light" },
];

const DIFF_LAYOUT_OPTIONS: { id: DiffLayoutPreference; label: string }[] = [
  { id: "split", label: "Split" },
  { id: "unified", label: "Unified" },
];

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
      class="w-[540px] max-w-[92%] max-h-[82%] rounded-xl border border-border bg-card shadow-lg overflow-hidden flex-col"
      onOpenChange={(e) => store.settingsOpen.set(e.open)}
    >
      {/* Header */}
      <View class="px-4 py-3 border-b border-border flex-row items-center justify-between">
        <View>
          <Text class="text-foreground text-sm font-semibold">Settings</Text>
          <Text class="text-muted-foreground text-xs">
            Persisted locally in native app storage
          </Text>
        </View>
        <Button
          testID="settings-close-btn"
          class="px-2.5 py-1 rounded bg-muted hover:bg-muted/80"
          onPress={() => store.settingsOpen.set(false)}
        >
          <Text class="text-foreground text-xs">Close</Text>
        </Button>
      </View>

      <Scroll class="flex-1" contentClass="p-4 gap-4">
        {/* Appearance */}
        <View class="gap-2">
          <Text class="text-muted-foreground text-xs font-semibold">APPEARANCE</Text>
          <View class="p-3 rounded-lg bg-background border border-border gap-3">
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
                        ? "px-2.5 py-1 rounded bg-primary"
                        : "px-2.5 py-1 rounded bg-muted hover:bg-muted/80"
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

            <View class="h-[1px] bg-border" />

            <View class="gap-2">
              <View>
                <Text class="text-foreground text-xs font-medium">Theme Palette</Text>
                <Text class="text-muted-foreground text-[11px]">
                  Built-in Kax palettes matching the Tauri desktop client
                </Text>
              </View>
              <View class="flex-row flex-wrap gap-1.5">
                {KAX_THEME_LIST.map((preset) => (
                  <Button
                    testID={`settings-preset-${preset.id}`}
                    class={
                      store.settings().themePreset === preset.id
                        ? "px-2.5 py-1.5 rounded bg-primary"
                        : "px-2.5 py-1.5 rounded bg-muted hover:bg-muted/80"
                    }
                    onPress={() => store.updateSettings({ themePreset: preset.id })}
                  >
                    <Text
                      class={
                        store.settings().themePreset === preset.id
                          ? "text-primary-foreground text-xs font-medium"
                          : "text-foreground text-xs"
                      }
                    >
                      {preset.name}
                    </Text>
                  </Button>
                ))}
              </View>
            </View>
          </View>
        </View>

        {/* Editor & Diff */}
        <View class="gap-2">
          <Text class="text-muted-foreground text-xs font-semibold">EDITOR & DIFF</Text>
          <View class="p-3 rounded-lg bg-background border border-border gap-3">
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
                  class="px-2.5 py-1 rounded bg-muted hover:bg-muted/80"
                  onPress={() =>
                    store.updateSettings({ editorFontSize: store.settings().editorFontSize - 1 })
                  }
                >
                  <Text class="text-foreground text-xs font-mono">-</Text>
                </Button>
                <Text testID="settings-font-value" class="text-foreground text-xs font-mono w-9 text-center">
                  {`${store.settings().editorFontSize}px`}
                </Text>
                <Button
                  testID="settings-font-inc"
                  class="px-2.5 py-1 rounded bg-muted hover:bg-muted/80"
                  onPress={() =>
                    store.updateSettings({ editorFontSize: store.settings().editorFontSize + 1 })
                  }
                >
                  <Text class="text-foreground text-xs font-mono">+</Text>
                </Button>
              </View>
            </View>

            <View class="h-[1px] bg-border" />

            <View class="flex-row items-center justify-between gap-3">
              <View class="flex-1">
                <Text class="text-foreground text-xs font-medium">Soft Wrap Lines</Text>
                <Text class="text-muted-foreground text-[11px]">
                  Wrap long lines in the native code editor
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

            <View class="h-[1px] bg-border" />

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
                        ? "px-2.5 py-1 rounded bg-primary"
                        : "px-2.5 py-1 rounded bg-muted hover:bg-muted/80"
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

        {/* Notifications */}
        <View class="gap-2">
          <Text class="text-muted-foreground text-xs font-semibold">NOTIFICATIONS</Text>
          <View class="p-3 rounded-lg bg-background border border-border gap-3">
            <View class="flex-row items-center justify-between gap-3">
              <View class="flex-1">
                <Text class="text-foreground text-xs font-medium">Approval Alerts</Text>
                <Text class="text-muted-foreground text-[11px]">
                  Send an OS notification and badge count when an agent waits for approval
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

            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-muted-foreground text-[11px]">
                {`OS permission: ${store.notificationPermission()}`}
              </Text>
              {store.notificationPermission() === "default" ? (
                <Button
                  testID="settings-request-notif-btn"
                  class="px-2.5 py-1 rounded bg-muted hover:bg-muted/80"
                  onPress={() => void store.requestNotificationPermission()}
                >
                  <Text class="text-foreground text-xs">Request Permission</Text>
                </Button>
              ) : null}
            </View>
          </View>
        </View>

        {/* Runtime & Auto-Update */}
        <View class="gap-2">
          <Text class="text-muted-foreground text-xs font-semibold">RUNTIME & UPDATES</Text>
          <View class="p-3 rounded-lg bg-background border border-border gap-2">
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-1">
                <Text class="text-foreground text-xs font-medium">
                  {`Kax Native Shell (nsh ${runtimeShell.nshVersion})`}
                </Text>
                <Text class="text-muted-foreground text-[11px]">
                  {runtimeShell.version
                    ? `Packaged v${runtimeShell.version} (build ${runtimeShell.build ?? 1})`
                    : "Running from local source (dev shell)"}
                </Text>
              </View>
              <Button
                testID="settings-check-updates-btn"
                class="px-2.5 py-1 rounded bg-muted hover:bg-muted/80 disabled:opacity-40"
                disabled={checkingUpdate()}
                onPress={() => void runUpdateCheck()}
              >
                <Text class="text-foreground text-xs">Check for Updates</Text>
              </Button>
            </View>

            {updateStatus() ? (
              <Text class="text-muted-foreground text-[11px]">{updateStatus()}</Text>
            ) : null}

            {availableUpdate() ? (
              <Button
                class="px-3 py-1.5 rounded bg-primary hover:bg-primary/90 items-center"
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
      </Scroll>

      {/* Footer */}
      <View class="px-4 py-2.5 border-t border-border bg-muted/20 flex-row items-center justify-between">
        <Button
          testID="settings-reset-btn"
          class="px-2.5 py-1 rounded bg-muted hover:bg-muted/80"
          onPress={() => store.resetSettings()}
        >
          <Text class="text-foreground text-xs">Reset to Defaults</Text>
        </Button>
        <Text class="text-muted-foreground text-[11px]">
          {store.daemonInfo()?.kaxVersion
            ? `kaxd v${store.daemonInfo()?.kaxVersion}`
            : "Local daemon disconnected"}
        </Text>
      </View>
    </Dialog>
  );
}
