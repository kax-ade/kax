import { Notifications, setColorScheme, signal, Storage, type NotificationPermission } from "nsh";
import { applyKaxTheme, createPalette } from "./theme";
import { migratedPluginThemeId } from "../../packages/client/src/plugins/builtinPluginIds";
import { readFonts } from "./fonts";
import { DEFAULT_FONTS } from "../../packages/client/src/theme/fonts";
import type { AppSettings, DiffLayoutPreference, ThemePreference } from "./types";
import { loadMachineSessionViews } from "../../packages/client/src/store/machineSessionView";
import { loadPluginPins } from "../../packages/client/src/store/pins";
import { readPluginWidgetPrefs } from "../../packages/client/src/workbench/pluginWidgets";
import { loadDraftLocations } from "../../packages/client/src/store/draftLocations";
import { emptySelectionMemory, loadSelectionMemory } from "../../packages/client/src/store/selectionMemory";
import { parseQuickSetup } from "../../packages/client/src/store/quickSetup";
import { isLocaleSetting } from "../../packages/client/src/i18n/locale";
import { DEFAULT_REPLY_LANGUAGE, isReplyLanguageSetting } from "../../packages/client/src/store/replyLanguage";
import { parseRegistryUrl } from "../../packages/client/src/plugins/registryUrl";
import { loadEffortByVendor } from "../../packages/client/src/components/effort";
import { loadHiddenModelSources, loadHiddenModels } from "../../packages/client/src/components/modelSources";
import { DEFAULT_SUMMARY_CARD_PREFS, loadSummaryCardPrefs, loadSummaryCardSections, loadSummarySubagents, type SummaryCardMode } from "../../packages/client/src/components/summary/summaryModel";
import { DEFAULT_STALL_MINUTES, isStallMinutes } from "../../packages/client/src/components/transcript/stallTiming";
import { DEFAULT_NOTIFICATION_MODE, isNotificationMode } from "../../packages/client/src/notifications/mode";
import { DEFAULT_LOG_LEVEL, isLogLevel } from "../../packages/client/src/components/transcript/levels";

import { bindings, defaults } from "./keybindings";
import { createProblems } from "./problems";

const unavailable="This machine's settings store could not be opened, so settings changed here stay in this window";
const unsaved="Your settings could not be saved, so they will not survive a restart";

export const SETTINGS_STORAGE_KEY = "kax.settings.v1";
export const DEFAULT_SETTINGS: AppSettings = {
  keybindings:defaults,
  quickSetup:parseQuickSetup(null),
  locale:"system",
  replyLanguage:DEFAULT_REPLY_LANGUAGE,
  localDisplayName:"Kax Native Shell",
  theme: "system",
  themePreset: "alaya-lab",
  notificationMode: DEFAULT_NOTIFICATION_MODE,
  notifyBackgroundTasks: true,
  logLevel:DEFAULT_LOG_LEVEL,
  fonts:DEFAULT_FONTS,
  stallMinutes:DEFAULT_STALL_MINUTES,
  editorFontSize: 13,
  editorSoftWrap: false,
  defaultDiffLayout: "split",
  sidebarWidth: 308,
  recentSearches: [],
  autoRegisterFolders: false,
  autoRegisterChosen: false,
  autoRegisteredFolders: [],
  summaryCard: DEFAULT_SUMMARY_CARD_PREFS,
  summaryFolds: {},
  effortByVendor: {},
  hiddenModelSources: {},
  hiddenModels: {},
  summaryAgents: {},
  railAutoHide: false,
  pinnedSessions: [],
  pinnedProjects: [],
  collapsedProjects: {},
  pinnedPlugins: {},
  pluginWidgets: {},
  hideProjectsWithoutLocalFolder: false,
  pluginConfirmationsOff: false,
  turnLockExperiment: false,
  remoteFeaturesExperiment: false,
  autoInstallUpdates:false,
  projectNames: {},
  lastChatLocations: {},
  selectionMemory: emptySelectionMemory(),
  showAutomatedSessions: false,
  machineSessionViews: {},
};

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(n)));
}

function isTheme(v: unknown): v is ThemePreference {
  return v === "system" || v === "light" || v === "dark";
}

function isDiffLayout(v: unknown): v is DiffLayoutPreference {
  return v === "split" || v === "unified";
}

export function normalizeSettings(raw: (Partial<AppSettings> & { notificationsEnabled?: boolean; summaryCardDefaultOpen?: boolean }) | null | undefined): AppSettings {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_SETTINGS };
  }
  const registry=typeof raw.registryUrl==="string"?parseRegistryUrl(raw.registryUrl):undefined;
  return {
    ...(registry?.ok?{registryUrl:registry.url}:{}),
    ...(Array.isArray(raw.installedPlugins)?{installedPlugins:raw.installedPlugins.filter(id=>typeof id==="string" && id)}:{}),
    ...(Array.isArray(raw.disabledAppPlugins)?{disabledAppPlugins:raw.disabledAppPlugins.filter(id=>typeof id==="string" && id)}:{}),
    ...(typeof raw.catalogCheckedAt==="string"?{catalogCheckedAt:raw.catalogCheckedAt}:{}),
    quickSetup:parseQuickSetup(raw.quickSetup),
    keybindings:bindings(raw.keybindings),
    locale:isLocaleSetting(raw.locale)?raw.locale:"system",
    replyLanguage:isReplyLanguageSetting(raw.replyLanguage)?raw.replyLanguage:DEFAULT_REPLY_LANGUAGE,
    ...(typeof raw.daemonAddress==="string" && raw.daemonAddress.trim()?{daemonAddress:raw.daemonAddress}:{}),
    localDisplayName:typeof raw.localDisplayName==="string" && raw.localDisplayName.trim() ?
      raw.localDisplayName.trim():DEFAULT_SETTINGS.localDisplayName,
    theme: isTheme(raw.theme) ? raw.theme : DEFAULT_SETTINGS.theme,
    recentSearches:Array.isArray(raw.recentSearches)
      ? [...new Set(raw.recentSearches.filter(s=>typeof s==="string").map(s=>s.trim()).filter(Boolean))].slice(0,10)
      : [],
    themePreset: typeof raw.themePreset==="string" && /^[a-z0-9-]+$/.test(raw.themePreset)
      ? migratedPluginThemeId(raw.themePreset)
      : DEFAULT_SETTINGS.themePreset,
    stallMinutes:isStallMinutes(raw.stallMinutes)?raw.stallMinutes:DEFAULT_STALL_MINUTES,
    notificationMode: isNotificationMode(raw.notificationMode) ? raw.notificationMode :
      raw.notificationsEnabled === false ? "off" : DEFAULT_NOTIFICATION_MODE,
    notifyBackgroundTasks: raw.notifyBackgroundTasks !== false,
    logLevel:isLogLevel(raw.logLevel)?raw.logLevel:DEFAULT_LOG_LEVEL,
    fonts:readFonts(raw.fonts),
    editorFontSize:
      typeof raw.editorFontSize === "number" && Number.isFinite(raw.editorFontSize)
        ? clamp(raw.editorFontSize, 11, 18)
        : DEFAULT_SETTINGS.editorFontSize,
    editorSoftWrap:
      typeof raw.editorSoftWrap === "boolean"
        ? raw.editorSoftWrap
        : DEFAULT_SETTINGS.editorSoftWrap,
    defaultDiffLayout: isDiffLayout(raw.defaultDiffLayout)
      ? raw.defaultDiffLayout
      : DEFAULT_SETTINGS.defaultDiffLayout,
    sidebarWidth:
      typeof raw.sidebarWidth === "number" && Number.isFinite(raw.sidebarWidth)
        ? clamp(Math.round(raw.sidebarWidth), 240, 560)
        : DEFAULT_SETTINGS.sidebarWidth,
    autoRegisterFolders: raw.autoRegisterChosen === true && raw.autoRegisterFolders === true,
    autoRegisterChosen: raw.autoRegisterChosen === true,
    autoRegisteredFolders: Array.isArray(raw.autoRegisteredFolders)
      ? raw.autoRegisteredFolders.filter(s => typeof s === "string") : [],
    // Older clients wrote false for everyone by default. Preserve an explicit opt-in.
    summaryCard: raw.summaryCard === undefined && raw.summaryCardDefaultOpen === true
      ? { wide: true, narrow: true }
      : loadSummaryCardPrefs(raw.summaryCard),
    summaryFolds: loadSummaryCardSections(raw.summaryFolds),
    effortByVendor: loadEffortByVendor(raw.effortByVendor),
    hiddenModelSources: loadHiddenModelSources(raw.hiddenModelSources),
    hiddenModels: loadHiddenModels(raw.hiddenModels),
    summaryAgents: loadSummarySubagents(raw.summaryAgents),
    pinnedSessions: Array.isArray(raw.pinnedSessions)
      ? raw.pinnedSessions.filter(key => typeof key === "string")
      : [],
    pinnedPlugins: loadPluginPins(raw.pinnedPlugins),
    pluginWidgets: readPluginWidgetPrefs(raw.pluginWidgets),
    pinnedProjects: Array.isArray(raw.pinnedProjects)
      ? raw.pinnedProjects.filter(key => typeof key === "string") : [],
    collapsedProjects: raw.collapsedProjects && typeof raw.collapsedProjects==="object" && !Array.isArray(raw.collapsedProjects)
      ? Object.fromEntries(Object.entries(raw.collapsedProjects).filter(([,value])=>value===true)) : {},
    projectNames: Object.fromEntries(Object.entries(raw.projectNames ?? {})
      .filter(([, value]) => typeof value === "string" && value.trim())),
    showAutomatedSessions: raw.showAutomatedSessions === true,
    hideProjectsWithoutLocalFolder: raw.hideProjectsWithoutLocalFolder === true,
    pluginConfirmationsOff: raw.pluginConfirmationsOff === true,
    turnLockExperiment: raw.turnLockExperiment === true,
    remoteFeaturesExperiment: raw.remoteFeaturesExperiment === true,
    autoInstallUpdates:raw.autoInstallUpdates===true,
    machineSessionViews: loadMachineSessionViews(raw.machineSessionViews),
    lastChatLocations: loadDraftLocations(raw.lastChatLocations),
    selectionMemory: loadSelectionMemory(raw.selectionMemory),
    railAutoHide:
      typeof raw.railAutoHide === "boolean"
        ? raw.railAutoHide
        : DEFAULT_SETTINGS.railAutoHide,
  };
}

export function nextThemePreference(current: ThemePreference): ThemePreference {
  if (current === "system") return "dark";
  if (current === "dark") return "light";
  return "system";
}

function applyThemeSafe(theme: ThemePreference) {
  try {
    setColorScheme(theme);
  } catch {
    // Headless or unsupported runtime
  }
}

export function createSettingsStore(nameChanged?:(name:string)=>void,
  write:(data:string)=>Promise<void>=data=>Storage.setItem(SETTINGS_STORAGE_KEY,data)) {
  const problems=createProblems();
  let writable=false;
  let early:Partial<AppSettings>|undefined;
  let earlySummary:Partial<AppSettings["summaryCard"]>|undefined;
  const settings = signal<AppSettings>({ ...DEFAULT_SETTINGS });
  const palette=createPalette(settings);
  function paint(){
    try{
      applyKaxTheme(palette.active(),settings().fonts);
      problems.clear("Theme");
    }catch(error){
      problems.report("Theme",error);
    }
  }
  const loaded = signal<boolean>(false);
  const notificationPermission = signal<NotificationPermission>("default");
  let nameRevision=0;
  function apply(next:AppSettings){
    const changed=settings().localDisplayName!==next.localDisplayName;
    settings.set(next);
    if (changed) {
      nameRevision++;
      nameChanged?.(next.localDisplayName);
    }
  }

  async function load(read:()=>Promise<string|null|undefined>=()=>Storage.getItem(SETTINGS_STORAGE_KEY)): Promise<AppSettings> {
    const revision=nameRevision;
    const previousSetup=settings().quickSetup;
    let parsed:Partial<AppSettings>|undefined;
    try {
      const [raw] = await Promise.all([read(),palette.load()]);
      if (raw!=null) {
        parsed = JSON.parse(raw) as Partial<AppSettings>;
        if(!parsed || typeof parsed!=="object" || Array.isArray(parsed)) throw Error("Invalid settings document");
      }
      writable=true;
      problems.clear(unavailable);
    } catch(error) {
      writable=false;
      problems.clear(unsaved);
      problems.report(unavailable,error);
    }
    if(writable) {
      try {
        const normalized=parsed?normalizeSettings({...parsed,...early}):{...settings()};
        if (earlySummary) normalized.summaryCard={...normalized.summaryCard,...earlySummary};
        if (!parsed && !early?.quickSetup) normalized.quickSetup=parseQuickSetup(null,true);
        if (previousSetup!==settings().quickSetup) normalized.quickSetup=settings().quickSetup;
        if (revision!==nameRevision) normalized.localDisplayName=settings().localDisplayName;
        apply(normalized);
        if(early || earlySummary) void persist(settings());
        applyThemeSafe(normalized.theme);
        paint();
      } catch(error) {
        problems.report("Some saved preferences could not be applied",error);
      }
    }
    early=undefined;
    earlySummary=undefined;
    loaded.set(true);
    await refreshNotificationPermission();
    return settings();
  }

  // Keep one in-flight save and coalesce changes made while it is pending.
  let pending:AppSettings|undefined;
  let saving=false;
  async function persist(next: AppSettings): Promise<void> {
    if (!writable) return;
    pending=next;
    if (saving) return;
    saving=true;
    try {
      while (writable && pending) {
        const snapshot=pending;
        pending=undefined;
        try {
          await write(JSON.stringify(snapshot));
          problems.clear(unsaved);
        } catch(error) {
          problems.report(unsaved,error,()=>void persist(settings()));
        }
      }
    } finally {
      saving=false;
    }
  }

  function update(patch: Partial<AppSettings>): AppSettings {
    if (patch.autoRegisterFolders !== undefined) patch = {...patch,autoRegisterChosen:true};
    if(!loaded()) {
      early={...early,...patch};
      if (patch.summaryCard) earlySummary=undefined;
    }
    const prev = settings();
    const previousPalette=palette.active();
    const next = normalizeSettings({ ...prev, ...patch });
    apply(next);
    if (next.theme !== prev.theme) {
      applyThemeSafe(next.theme);
    }
    if (previousPalette !== palette.active() || next.fonts.display !== prev.fonts.display ||
        next.fonts.body !== prev.fonts.body || next.fonts.mono !== prev.fonts.mono) {
      paint();
    }
    void persist(next);
    return next;
  }

  function setSummaryOpen(mode: SummaryCardMode, open: boolean) {
    const prefs = settings().summaryCard;
    if (prefs[mode] === open) return;
    if (!loaded()) {
      // A click during startup must not overwrite the other mode still being read.
      earlySummary={...earlySummary,[mode]:open};
      apply({...settings(),summaryCard:{...prefs,[mode]:open}});
    } else {
      update({summaryCard:{...prefs,[mode]:open}});
    }
  }

  function reset(): AppSettings {
    const next = { ...DEFAULT_SETTINGS };
    if(!loaded()) {early=next;earlySummary=undefined;}
    apply(next);
    applyThemeSafe(next.theme);
    paint();
    void persist(next);
    return next;
  }

  function cycleTheme(): ThemePreference {
    const next = nextThemePreference(settings().theme);
    update({ theme: next });
    return next;
  }

  async function refreshNotificationPermission(): Promise<NotificationPermission> {
    try {
      const perm = await Notifications.permission();
      notificationPermission.set(perm);
      return perm;
    } catch {
      notificationPermission.set("unavailable");
      return "unavailable";
    }
  }

  async function requestNotificationPermission(): Promise<NotificationPermission> {
    try {
      const perm = await Notifications.requestPermission();
      notificationPermission.set(perm);
      return perm;
    } catch {
      notificationPermission.set("unavailable");
      return "unavailable";
    }
  }

  return {
    problems,
    palette,
    settings,
    loaded,
    notificationPermission,
    load,
    update,
    setSummaryOpen,
    reset,
    cycleTheme,
    refreshNotificationPermission,
    requestNotificationPermission,
  };
}

export type SettingsStore = ReturnType<typeof createSettingsStore>;
