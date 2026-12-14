import { localeSettings, openUrl, Scroll, signal, Text, View } from "nsh";
import { CopyDiagnostics } from "./CopyDiagnostics";
import { Feedback } from "./Feedback";
import { AccountSettings } from "./AccountSettings";
import { AboutLinks, Notices } from "./About";
import { Button, Dialog, Menu, MenuItem, Switch } from "nsh/base";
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
import { Icon, MenuCheck } from "../ui/icons";
import { settingsFrame, SettingsSectionPicker } from "./SettingsSectionPicker";
import { STALL_MINUTES_OPTIONS } from "../../../packages/client/src/components/transcript/stallTiming";
import { settings as labels } from "../../../packages/client/src/i18n/catalogs/en/settings";
import { LOCALES, LOCALE_LABELS, resolveLocale } from "../../../packages/client/src/i18n/locale";
import { REPLY_LANGUAGES, REPLY_LANGUAGE_LABELS, type ReplyLanguageSetting } from "../../../packages/client/src/store/replyLanguage";
import { languageLabel, settingsLabels } from "../locale";
import { ExperimentalBadge } from "./ExperimentalBadge";
import {
  ICON_BTN_24,
  MENU_ITEM_CLASS, MENU_POPUP_CLASS,
  SECTION_LABEL,
  SETTINGS_DIALOG_SIZE,
} from "../ui/tokens";

const SECTIONS: { id: SettingsSection; label: string }[] = [
  { id: "appearance", label: "Appearance" },
  { id: "notifications", label: "Notifications" },
  { id: "keybindings", label: "Keybindings" },
  { id: "account", label: "Account" },
  { id: "experiments", label: "Experiments" },
  { id: "about", label: "About" },
];

const THEME_OPTIONS: { id: ThemePreference; label: "modeSystem"|"modeLight"|"modeDark" }[] = [
  { id: "system", label: "modeSystem" },
  { id: "light", label: "modeLight" },
  { id: "dark", label: "modeDark" },
];

export function AppearanceOptions(props:{store:KaxStore}) {
  const store=props.store;
  const locale=()=>store.settings().locale;
  const t=()=>settingsLabels(locale()).appearance;
  return <>
    <View class="gap-1">
      <Text class="text-muted-foreground text-xs">{t().theme}</Text>
      <Menu placement="bottom" align="start" offset={4}
        popupClass={`w-64 ${MENU_POPUP_CLASS}`}
        trigger={
          <Button testID="settings-palette" class="h-8 rounded-sm px-2 border border-input hover:bg-accent flex-row items-center justify-between">
            <Text class="text-foreground text-sm">{KAX_THEME_LIST.find(p => p.id === store.settings().themePreset)?.name}</Text>
            <Icon name="chevronDown" size={14} />
          </Button>
        }>
        {KAX_THEME_LIST.map(preset => (
          <MenuItem testID={`settings-preset-${preset.id}`} class={MENU_ITEM_CLASS}
            onSelect={() => store.updateSettings({ themePreset: preset.id })}>
            <MenuCheck selected={store.settings().themePreset === preset.id} />
            <Text class="text-popover-foreground text-sm">{preset.name}</Text>
          </MenuItem>
        ))}
      </Menu>
    </View>
    <View class="gap-1">
      <Text class="text-muted-foreground text-xs">{t().mode}</Text>
      <View class="flex-row gap-1">
        {THEME_OPTIONS.map(opt => (
          <Button testID={`settings-theme-${opt.id}`}
            class={store.settings().theme === opt.id ? "h-8 px-3 justify-center rounded-md bg-primary" : "h-8 px-3 justify-center rounded-md bg-accent hover:bg-row-selected"}
            onPress={() => store.updateSettings({ theme: opt.id })}>
            <Text class={store.settings().theme === opt.id ? "text-primary-foreground text-xs font-medium" : "text-foreground text-xs font-medium"}>{t()[opt.label]}</Text>
          </Button>
        ))}
      </View>
    </View>
    <View class="gap-1">
      <Text class="text-muted-foreground text-xs">{t().language}</Text>
      <Menu placement="bottom" align="start" offset={4} popupClass={"w-64 "+MENU_POPUP_CLASS}
        trigger={<Button testID="settings-language" accessibilityLabel={t().languageAria}
          class="h-8 rounded-sm px-2 border border-input hover:bg-accent flex-row items-center justify-between">
          <Text class="text-foreground text-sm">{languageLabel(locale(),locale())}</Text>
          <Icon name="chevronDown" size={14}/>
        </Button>}>
        {(["system",...LOCALES] as const).map(choice=>
          <MenuItem testID={"language-"+choice} class={MENU_ITEM_CLASS} onSelect={()=>store.updateSettings({locale:choice})}>
            <MenuCheck selected={locale()===choice}/>
            <Text class="text-popover-foreground text-sm">{languageLabel(choice,locale())}</Text>
          </MenuItem>)}
      </Menu>
    </View>
  </>;
}

function ReplyLanguage(props:{store:KaxStore}) {
  const prefs=props.store.settings;
  const t=()=>settingsLabels(prefs().locale).appearance;
  function label(value:ReplyLanguageSetting) {
    if (value==="off") return t().replyLanguageOff;
    if (value==="app") return t().replyLanguageApp.replace("{{language}}",LOCALE_LABELS[resolveLocale(prefs().locale,localeSettings().languages)]);
    return REPLY_LANGUAGE_LABELS[value];
  }
  return <View class="gap-1">
    <Text class="text-muted-foreground text-xs">{t().replyLanguage}</Text>
    <Menu placement="bottom" align="start" offset={4} popupClass={"w-64 "+MENU_POPUP_CLASS}
      trigger={<Button testID="settings-reply" accessibilityLabel={t().replyLanguageAria}
        class="h-8 rounded-sm px-2 border border-input hover:bg-accent flex-row items-center justify-between">
        <Text class="text-foreground text-sm">{label(prefs().replyLanguage)}</Text>
        <Icon name="chevronDown" size={14}/>
      </Button>}>
      {(["off","app",...REPLY_LANGUAGES] as const).map(choice=>
        <MenuItem testID={"reply-"+choice} class={MENU_ITEM_CLASS} onSelect={()=>props.store.updateSettings({replyLanguage:choice})}>
          <MenuCheck selected={prefs().replyLanguage===choice}/>
          <Text class="text-popover-foreground text-sm">{label(choice)}</Text>
        </MenuItem>)}
    </Menu>
    <Text class="text-muted-foreground text-xs">{t().replyLanguageHint}</Text>
  </View>;
}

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
 * (`w-44 bg-accent` navigation rail on left + section header & scrollable body on right).
 */
const stallLabel = (minutes:number)=>minutes===0 ? labels.notifications.stallOff :
  labels.notifications.stallAfter.replace("{{minutes}}",String(minutes));

export function SettingsModal(props: { store: KaxStore; openExternal?:(url:string)=>Promise<boolean> }) {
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
  const experiments=()=>settingsLabels(store.settings().locale).experiments;
  const frame = settingsFrame();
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
      class={`${SETTINGS_DIALOG_SIZE} rounded-xl bg-background shadow-lg overflow-hidden flex-row`}
      onOpenChange={(e) => store.settingsOpen.set(e.open)}
    >
      <View class="flex-1 flex-row" onLayout={e=>frame.measure(e.bounds.size.width)}>
      {!frame.compact() ? <View testID="settings-rail" class="w-44 bg-accent p-2 flex-col gap-0.5">
        <View class="px-2 pt-1 pb-2">
          <Text class="text-foreground text-sm font-semibold">Settings</Text>
        </View>
        {SECTIONS.map((s) => (
          <Button
            testID={`settings-nav-${s.id}`}
            class={activeSection() === s.id ? "h-6 justify-center px-2 rounded-md bg-background" : "h-6 justify-center px-2 rounded-md hover:bg-background/60"}
            onPress={() => store.settingsSection.set(s.id)}
          >
            <Text class="text-foreground text-xs font-medium">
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
      </View> : null}

      {/* Right Content Pane */}
      <View class="flex-1 min-w-0 flex-col bg-background">
        <View class="h-[52px] px-4 flex-row items-center justify-between gap-2">
          {frame.compact() ? <SettingsSectionPicker id="settings" label="Settings" value={activeSection()}
            choices={SECTIONS.map(s=>({...s,select:()=>store.settingsSection.set(s.id)}))}/> :
          <View class="flex-row items-center gap-1.5">
            <Text testID="settings-section-title" class="text-foreground text-sm font-medium">
              {activeLabel()}
            </Text>
          </View>}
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
              <AppearanceOptions store={store}/>
              <ReplyLanguage store={store}/>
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
                <View class="flex-row flex-wrap items-center gap-2 justify-between">
                  <Text class="text-foreground text-xs font-medium">{labels.notifications.stall}</Text>
                  <Menu placement="bottom" align="end" popupClass={"w-48 "+MENU_POPUP_CLASS}
                    trigger={<Button testID="settings-stall-minutes" class="px-2 py-1 rounded-md bg-accent flex-row gap-1">
                      <Text class="text-xs text-foreground">{stallLabel(store.settings().stallMinutes)}</Text>
                      <Icon name="chevronDown" size={12}/>
                    </Button>}>
                    {STALL_MINUTES_OPTIONS.map(minutes=><MenuItem testID={"stall-after-"+minutes} class={MENU_ITEM_CLASS}
                      onSelect={()=>store.updateSettings({stallMinutes:minutes})}>
                      <MenuCheck selected={store.settings().stallMinutes===minutes}/>
                      <Text class="text-xs text-foreground">{stallLabel(minutes)}</Text>
                    </MenuItem>)}
                  </Menu>
                </View>
                <Text class="text-muted-foreground text-[11px]">Mark background jobs as stuck when no update arrives within this time.</Text>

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
            store.settingsOpen() ? <AccountSettings store={store}/> : null
          ) : activeSection() === "experiments" ? (
            <View class="gap-3">
              <Text class="text-muted-foreground text-xs">{experiments().lead}</Text>
              <View class="p-3.5 rounded-md bg-card border border-border gap-3">
                <View class="flex-row items-start justify-between gap-3">
                  <View class="flex-1 gap-1">
                    <View class="flex-row flex-wrap items-center gap-2">
                      <Text class="text-foreground text-xs font-medium">{experiments().remoteFeatures}</Text>
                      <ExperimentalBadge store={store}/>
                    </View>
                    <Text class="text-muted-foreground text-[11px]">{experiments().remoteFeaturesHint}</Text>
                  </View>
                  <Switch checked={store.settings().remoteFeaturesExperiment} testID="remote-features-switch"
                    accessibilityLabel={experiments().remoteFeaturesAria}
                    trackClass="w-10 h-5 rounded-full bg-muted checked:bg-primary p-0.5 justify-center"
                    thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-5"
                    onChange={e=>store.updateSettings({remoteFeaturesExperiment:e.checked})}/>
                </View>
                <View class="flex-row items-start justify-between gap-3">
                  <View class="flex-1 gap-1">
                    <View class="flex-row flex-wrap items-center gap-2">
                      <Text class="text-foreground text-xs font-medium">{experiments().turnLock}</Text>
                      <ExperimentalBadge store={store}/>
                    </View>
                    <Text class="text-muted-foreground text-[11px]">{experiments().turnLockHint}</Text>
                  </View>
                  <Switch checked={store.settings().turnLockExperiment} testID="turn-lock-switch"
                    accessibilityLabel={experiments().turnLockAria}
                    trackClass="w-10 h-5 rounded-full bg-muted checked:bg-primary p-0.5 justify-center"
                    thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-5"
                    onChange={e=>store.updateSettings({turnLockExperiment:e.checked})}/>
                </View>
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
                <AboutLinks store={store} openExternal={props.openExternal}/>
                <CopyDiagnostics store={store} version={runtimeShell.version||"dev"}/>
                <Feedback store={store} version={runtimeShell.version||"dev"}/>
                <Notices store={store}/>
              </View>
            </View>
          )}
          {frame.compact() ? <Button testID="settings-reset-btn" class="self-start px-2 py-1.5 rounded-md hover:bg-row-hover"
            onPress={()=>store.resetSettings()}><Text class="text-muted-foreground text-xs">Reset to Defaults</Text></Button> : null}
        </Scroll>
      </View>
      </View>
    </Dialog>
  );
}
