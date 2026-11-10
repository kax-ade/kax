/**
 * The locale *setting* is not the locale. `"system"` is a stored preference meaning "follow the
 * host", the same way `ThemeMode: "system"` means "follow `prefers-color-scheme`" -- so the thing
 * persisted in `cadre.settings` and the thing handed to i18next are two different types, and
 * conflating them is how a saved preference turns into a resolved value that can never be
 * un-resolved.
 */
export type LocaleSetting = "system" | Locale;

/** The locales that actually have a catalog. Adding one here without a catalog is a type error. */
export const LOCALES = ["en", "zh-CN", "ja"] as const;
export type Locale = (typeof LOCALES)[number];

/**
 * Annotated `as const satisfies Locale` rather than `: Locale`, which matters more than it looks:
 * with the wider annotation `typeof DEFAULT_LOCALE` is `Locale`, so the
 * `Exclude<Locale, typeof DEFAULT_LOCALE>` that types the catalog loader map in ./index.ts
 * collapses to `never` and the map becomes uncallable.
 */
export const DEFAULT_LOCALE = "en" as const satisfies Locale;

/** What the Language select shows. Endonyms, deliberately: a reader who cannot read the current
 * UI language still needs to find their own, and "Chinese" is no help to someone who only reads
 * Chinese. This is why these are not translated strings. */
export const LOCALE_LABELS: Readonly<Record<Locale, string>> = {
  en: "English",
  "zh-CN": "简体中文",
  ja: "日本語",
};

function isLocale(value: string): value is Locale {
  return (LOCALES as readonly string[]).includes(value);
}

/**
 * Resolve a host language tag to a catalog we have.
 *
 * Matches on the primary subtag rather than the whole tag, so `zh`, `zh-Hans`, `zh-CN` and
 * `zh-Hans-CN` all reach the Simplified catalog. That is deliberately generous and deliberately
 * wrong for one case: `zh-TW` is Traditional and gets Simplified rather than English, because a
 * Traditional reader is far better served by Simplified than by a language they may not read at
 * all. Add a `zh-TW` catalog and this comment becomes a bug.
 */
export function resolveHostLocale(tags: readonly string[]): Locale {
  for (const tag of tags) {
    if (isLocale(tag)) return tag;
    const primary = tag.split("-")[0]?.toLowerCase();
    if (primary === "zh") return "zh-CN";
    if (primary === "ja") return "ja";
    if (primary === "en") return "en";
  }
  return DEFAULT_LOCALE;
}

/** Collapse a stored setting into the locale to actually load. */
export function resolveLocale(setting: LocaleSetting, tags: readonly string[]): Locale {
  return setting === "system" ? resolveHostLocale(tags) : setting;
}

/** The host's preferred tags, most-preferred first, in whatever environment we are in. */
export function hostLanguageTags(): readonly string[] {
  if (typeof navigator === "undefined") return [];
  // `languages` is the ordered list and the one to prefer; `language` is the single fallback that
  // jsdom and older webviews expose. Neither is guaranteed, hence the guards.
  const nav = navigator as Navigator & { languages?: readonly string[]; language?: string };
  if (nav.languages && nav.languages.length > 0) return nav.languages;
  return nav.language ? [nav.language] : [];
}

export function isLocaleSetting(value: unknown): value is LocaleSetting {
  return typeof value === "string" && (value === "system" || isLocale(value));
}
