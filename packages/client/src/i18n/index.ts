import i18next, { type ParseKeys, type TFunction } from "i18next";
import { initReactI18next, useTranslation } from "react-i18next";
import { en, type Catalog } from "./catalogs/en/index.js";
import { DEFAULT_LOCALE, type Locale } from "./locale.js";

/**
 * The i18next singleton, initialised **synchronously at module scope with English inlined**, and
 * deliberately with no `I18nextProvider` anywhere in the tree.
 *
 * That combination is load-bearing, not incidental. `react-i18next` falls back to the default
 * i18next instance when no provider is mounted, and 142 test files render components bare -- so
 * importing this module for its side effect is what lets ~158 existing assertions on literal
 * English text keep passing without a single test being rewritten. Wrap the app in a provider and
 * nothing breaks; make English *async* and everything does, because `t()` would return keys until
 * a promise settled and every one of those assertions would fail on the first render.
 *
 * Hence also `useSuspense: false`: with English already in memory there is nothing to suspend on,
 * and a Suspense boundary would only add a way for a bare-rendered component to throw.
 */
if (!i18next.isInitialized) {
  // Not awaited on purpose. With `resources` supplied inline and no backend plugin, i18next
  // completes initialisation synchronously -- the promise is already settled by the time this
  // statement returns, and `i18n.init-is-synchronous.test.ts` fails if that ever stops being true.
  void i18next.use(initReactI18next).init({
    lng: DEFAULT_LOCALE,
    fallbackLng: DEFAULT_LOCALE,
    defaultNS: "translation",
    resources: { [DEFAULT_LOCALE]: { translation: en } },
    // React escapes interpolated values already; letting i18next escape them too turns an
    // apostrophe in a project name into `&#39;`.
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
}

/**
 * Catalogs for every non-default locale, loaded on demand.
 *
 * Typed as an exhaustive record over `Exclude<Locale, typeof DEFAULT_LOCALE>`, so adding a locale
 * to `LOCALES` without adding its loader here does not compile. Each value is a dynamic import,
 * which keeps non-English catalogs out of the initial chunk for the English majority.
 */
const LOADERS: Record<Exclude<Locale, typeof DEFAULT_LOCALE>, () => Promise<Catalog>> = {
  "zh-CN": async () => (await import("./catalogs/zh-CN/index.js")).zhCN,
  ja: async () => (await import("./catalogs/ja/index.js")).ja,
};

const loaded = new Set<Locale>([DEFAULT_LOCALE]);

/** Fetch and register a locale's catalog. Idempotent, and a no-op for English. */
export async function loadLocale(locale: Locale): Promise<void> {
  if (loaded.has(locale)) return;
  const load = LOADERS[locale as Exclude<Locale, typeof DEFAULT_LOCALE>];
  const catalog = await load();
  i18next.addResourceBundle(locale, "translation", catalog, true, true);
  loaded.add(locale);
}

/**
 * Commit a locale that is already loaded.
 *
 * Split from `changeLocale` so a caller that awaited the catalog can re-check, after the await,
 * whether its request is still the current one before mutating global state. `bootstrap.ts` needs
 * exactly that; see the generation counter there.
 */
export async function applyLocale(locale: Locale): Promise<void> {
  if (i18next.language !== locale) await i18next.changeLanguage(locale);
  // Lets CSS (`:lang()`), font fallback and the webview's own text handling agree with the UI.
  if (typeof document !== "undefined") document.documentElement.lang = locale;
}

/**
 * Switch the active locale, loading its catalog first.
 *
 * The order matters: registering the bundle before `changeLanguage` means React never re-renders
 * against a language whose catalog has not landed, so there is no frame of untranslated keys.
 *
 * This form has no staleness check, so it is only safe where calls cannot overlap -- tests, and
 * one-shot switches. Anything driven by user input should use `bootstrap.ts`, which guards it.
 */
export async function changeLocale(locale: Locale): Promise<void> {
  await loadLocale(locale);
  await applyLocale(locale);
}

export { i18next };
export const t = i18next.t.bind(i18next);

/**
 * Every valid key, as a union of string literals.
 *
 * Needed because the `CustomTypeOptions` augmentation makes `t` reject a plain `string` -- which is
 * the whole point, but it means the repeated `Record<Enum, label>` idiom cannot simply hold keys:
 * annotate such a map `Record<K, string>` and its values widen, so `t(MAP[k])` stops compiling.
 *
 * Declare those maps `as const satisfies Record<K, MessageKey>` instead. `as const` keeps each value
 * a literal so `t` accepts it; `satisfies` still checks every entry names a real key, so a typo is
 * caught at the map rather than at the call site.
 */
export type MessageKey = ParseKeys<"translation">;

/**
 * The hook every component must use, re-exported from here rather than imported from
 * `react-i18next` directly.
 *
 * This indirection is the fix for a real bug, not a style preference. `useTranslation` reads the
 * *global* i18next instance, so it works whether or not anything initialised it -- it simply
 * returns the key as the translation when nothing did. The first cut of this module was imported
 * only by `vitest.setup.ts`, which meant every test passed while the built app rendered
 * `settings.appearance.theme` on screen, because no module in the production graph pulled the
 * initialisation in. Routing the hook through this file makes using a translation and initialising
 * i18next the same import, so the failure mode cannot recur.
 *
 * `startI18nBootstrap` still has to be called for the *locale setting* to be honoured; without it
 * the app is correct but permanently English.
 */
export function useT(): TFunction {
  return useTranslation().t;
}

/**
 * The active language tag, for the `Intl` formatters a catalog cannot cover.
 *
 * A date and a clock time are not translatable strings: no catalog can hold "4:12 PM" against
 * "16:12", and hand-rolling either is how you end up with a hard-coded meridiem in a 24-hour locale.
 * `Intl` is the right tool and it needs the tag — but every `Intl` and `toLocale*` API defaults to
 * the **host** locale when given `undefined`, so a Chinese UI on an English machine formats in
 * English and no assertion in an English test run can see it. That gap is the whole reason this
 * exists rather than callers passing `undefined`.
 *
 * Through `useTranslation` rather than reading `i18next.language` directly, so a component that
 * formats a date re-renders when the language changes, exactly as one that reads a string does.
 */
export function useLocale(): string {
  return useTranslation().i18n.language || DEFAULT_LOCALE;
}
