import { useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";
import { useSessionState } from "../../react/context.js";
import { usePlatform } from "../../platform/context.js";
import type { ThemeMode } from "../../theme/schema.js";
import { AVAILABLE_FONTS } from "../../theme/fonts.js";
import { selectActiveTheme, selectAvailableThemes } from "../../theme/availableThemes.js";
import { useT, type MessageKey } from "../../i18n/index.js";
import { hostLanguageTags, LOCALES, LOCALE_LABELS, resolveLocale, type LocaleSetting } from "../../i18n/locale.js";
import { REPLY_LANGUAGES, REPLY_LANGUAGE_LABELS, type ReplyLanguageSetting } from "../../store/replyLanguage.js";
import { LOG_LEVELS, type LogLevel } from "../transcript/levels.js";
import { Button } from "../ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";
import { Switch } from "../ui/switch.js";

const MODES: ThemeMode[] = ["system", "light", "dark"];

/**
 * Mode and font-role labels go through keys rather than rendering the enum value directly, which
 * is what the old `{m}` and `{role}` did. English still resolves to the same lowercase words --
 * `AppearanceSettings.test.tsx:30` selects `{ name: "dark" }` -- but Chinese no longer shows the
 * raw identifier.
 */
const MODE_KEYS = {
  light: "settings.appearance.modeLight",
  dark: "settings.appearance.modeDark",
  system: "settings.appearance.modeSystem",
} as const satisfies Record<ThemeMode, MessageKey>;

const FONT_ROLE_KEYS = {
  display: "settings.appearance.fontDisplay",
  body: "settings.appearance.fontBody",
  mono: "settings.appearance.fontMono",
} as const;

/**
 * What each rung of the transcript log ladder admits, said beside its id.
 *
 * The ids are not translated — they are the conventional tokens of every logger, and `LogPart`
 * prints the same word in the transcript's own marker, so translating them here would make the
 * setting and the rows it governs disagree. These sentences are what a reader actually chooses on.
 */
const LOG_LEVEL_KEYS = {
  error: "settings.appearance.logLevelErrorHint",
  warn: "settings.appearance.logLevelWarnHint",
  info: "settings.appearance.logLevelInfoHint",
  debug: "settings.appearance.logLevelDebugHint",
  trace: "settings.appearance.logLevelTraceHint",
} as const satisfies Record<LogLevel, MessageKey>;

/** `system` first: it is the default, and it is the only option that does not name a language, so
 * listing it among the endonyms would read as a third language. */
const LOCALE_SETTINGS: LocaleSetting[] = ["system", ...LOCALES];

function subscribeHostLanguage(onChange: () => void) {
  window.addEventListener("languagechange", onChange);
  return () => window.removeEventListener("languagechange", onChange);
}

// A primitive snapshot stays stable between reads, while tracking every ordered preference.
const getHostLanguages = () => hostLanguageTags().join(",");
const getServerLanguage = () => "";

function hostLanguageName(tag: string): string {
  if (!tag) return "";
  try {
    return new Intl.DisplayNames([tag], { type: "language" }).of(new Intl.Locale(tag).language) ?? tag;
  } catch {
    return tag;
  }
}

/**
 * No Layout section: buddy is the only arrangement the app offers.
 *
 * There used to be a pair of buttons here choosing between buddy and workbench
 * mode. Workbench mode is not deleted - it is still in `store.ts` as a
 * `LayoutMode`, still enforced-by-absence in `AppShell`, and still driven by the
 * scenarios - but it is no longer something a user can select, and this was the
 * only place they could. `store.ts` declines to load a saved one for the same
 * reason; see `DEFAULT_LAYOUT_MODE`.
 */
export function AppearanceSettings({ setupOnly = false }: { setupOnly?: boolean }) {
  const t = useT();
  const hostLanguageSnapshot = useSyncExternalStore(subscribeHostLanguage, getHostLanguages, getServerLanguage);
  const hostLanguages = hostLanguageSnapshot ? hostLanguageSnapshot.split(",") : [];
  const systemLanguage = hostLanguageName(hostLanguages[0] ?? "");
  const platform = usePlatform();
  const themes = useSessionState(useShallow((s) => selectAvailableThemes(s).map((t) => [t.id, t.name] as const)));
  const themeId = useSessionState((s) => s.themeId);
  const mode = useSessionState((s) => s.themeMode);
  const setThemeId = useSessionState((s) => s.setThemeId);
  const setThemeMode = useSessionState((s) => s.setThemeMode);
  const fonts = useSessionState((s) => s.fonts);
  const setFonts = useSessionState((s) => s.setFonts);
  const locale = useSessionState((s) => s.locale);
  const setLocale = useSessionState((s) => s.setLocale);
  const replyLanguage = useSessionState((s) => s.replyLanguage);
  const setReplyLanguage = useSessionState((s) => s.setReplyLanguage);
  const logLevel = useSessionState((s) => s.logLevel);
  const setLogLevel = useSessionState((s) => s.setLogLevel);
  const showAutomated = useSessionState((s) => s.showAutomatedSessions);
  const setShowAutomated = useSessionState((s) => s.setShowAutomatedSessions);
  // What the page is painting, which is not always `themeId`: a plugin theme whose plugin was
  // disabled leaves the id dangling and the bootstrap on the first built-in. The Select shows that
  // one rather than an empty trigger, and Export exports what is on screen.
  const active = useSessionState(selectActiveTheme);

  return (
    <div className="flex flex-col gap-4 text-sm" data-testid="appearance-settings">
      <div>
        <div className="mb-1 text-xs font-medium text-muted-foreground">{t("settings.appearance.theme")}</div>
        <Select value={active?.id ?? themeId} onValueChange={setThemeId}>
          <SelectTrigger aria-label={t("settings.appearance.themeAria")} className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent>
            {themes.map(([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>

      <div>
        <div id="appearance-mode-label" className="mb-1 text-xs font-medium text-muted-foreground">{t("settings.appearance.mode")}</div>
        {/* The chosen mode was carried by fill colour alone. `aria-pressed` says it to a screen
            reader too, and the group is named by the label above it. */}
        <div role="group" aria-labelledby="appearance-mode-label" className="flex w-fit gap-1">
          {MODES.map((m) => (
            <Button
              key={m}
              size="sm"
              variant={mode === m ? "default" : "outline"}
              aria-pressed={mode === m}
              className="capitalize"
              onClick={() => setThemeMode(m)}
            >
              {t(MODE_KEYS[m])}
            </Button>
          ))}
        </div>
      </div>

      <div>
        <div className="mb-1 text-xs font-medium text-muted-foreground">{t("settings.appearance.language")}</div>
        <Select value={locale} onValueChange={(v) => setLocale(v as LocaleSetting)}>
          <SelectTrigger aria-label={t("settings.appearance.languageAria")} className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent>
            {LOCALE_SETTINGS.map((option) => (
              <SelectItem key={option} value={option}>
                {option === "system"
                  ? `${t("settings.appearance.modeSystem")}${systemLanguage ? ` (${systemLanguage})` : ""}`
                  : LOCALE_LABELS[option]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {!setupOnly && (
        <>
          {/* Beside the app's own language, because it is the same kind of choice about a different
              reader: the agent. Restated with every message rather than said once — see
              `replyLanguage.ts` (#1383). */}
          <div data-testid="reply-language-setting">
            <div className="mb-1 text-xs font-medium text-muted-foreground">{t("settings.appearance.replyLanguage")}</div>
            <Select value={replyLanguage} onValueChange={(v) => setReplyLanguage(v as ReplyLanguageSetting)}>
              <SelectTrigger aria-label={t("settings.appearance.replyLanguageAria")} className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="off">{t("settings.appearance.replyLanguageOff")}</SelectItem>
                <SelectItem value="app">
                  {t("settings.appearance.replyLanguageApp", { language: LOCALE_LABELS[resolveLocale(locale, hostLanguages)] })}
                </SelectItem>
                {REPLY_LANGUAGES.map((code) => <SelectItem key={code} value={code}>{REPLY_LANGUAGE_LABELS[code]}</SelectItem>)}
              </SelectContent>
            </Select>
            <div className="mt-1 text-xs text-muted-foreground">{t("settings.appearance.replyLanguageHint")}</div>
          </div>

          <div>
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
              <span>{t("settings.appearance.fonts")}</span>
              {active?.fonts ? <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => setFonts({ ...fonts, ...active.fonts })}>{t("settings.appearance.useThemeFonts")}</Button> : null}
            </div>
            <div className="flex flex-col gap-2">
              {(["display", "body", "mono"] as const).map((role) => (
                <div key={role} className="flex items-center justify-between gap-2">
                  <span className="text-xs capitalize text-muted-foreground">{t(FONT_ROLE_KEYS[role])}</span>
                  <Select value={fonts[role]} onValueChange={(v) => setFonts({ ...fonts, [role]: v })}>
                    {/* The interpolated role is itself translated, or Chinese would read "display字体". */}
                    <SelectTrigger aria-label={t("settings.appearance.fontAria", { role: t(FONT_ROLE_KEYS[role]) })} className="w-48"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {AVAILABLE_FONTS[role].map((f) => <SelectItem key={f} value={f}>{f}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              ))}
            </div>
          </div>

          <div>
            <div className="mb-1 text-xs font-medium text-muted-foreground">
              {t("settings.appearance.logLevel")}
            </div>
            <Select value={logLevel} onValueChange={(v) => setLogLevel(v as LogLevel)}>
              <SelectTrigger aria-label={t("settings.appearance.logLevelAria")} className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                {LOG_LEVELS.map((option) => (
                  <SelectItem key={option} value={option}>
                    {/* The level id and then what it withholds, because the id alone does not say: a
                        reader choosing between `info` and `debug` is choosing between "things that
                        happened" and "and the machinery too", and neither word implies the other. */}
                    {`${option} — ${t(LOG_LEVEL_KEYS[option])}`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {/* Said once, under the control: rows below the level are simply absent from the
                transcript, and a reader who does not know that has no way to find out. */}
            <div className="mt-1 text-xs text-muted-foreground">{t("settings.appearance.logLevelHint")}</div>
          </div>

          {/* What the session list shows, beside what a transcript shows (#977). A machine running
              agent reviews mirrors every `claude -p` and `codex exec` run; off keeps them out of the
              list, search and the import count, and the list's own foot says how many it left out. */}
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <label htmlFor="settings-show-automated" className="text-sm font-medium">
                {t("settings.appearance.showAutomated")}
              </label>
              <div id="settings-show-automated-hint" className="mt-1 text-xs text-muted-foreground">
                {t("settings.appearance.showAutomatedHint")}
              </div>
            </div>
            <Switch
              id="settings-show-automated"
              aria-describedby="settings-show-automated-hint"
              checked={showAutomated}
              onCheckedChange={setShowAutomated}
            />
          </div>

          <div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => active && void platform.exportTheme(active.id, JSON.stringify(active, null, 2)).catch(() => {})}
            >
              {t("settings.appearance.exportTheme")}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
