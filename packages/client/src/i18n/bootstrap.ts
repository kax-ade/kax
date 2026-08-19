import type { StoreApi } from "zustand/vanilla";
import type { SessionState } from "../store/store.js";
import { applyLocale, loadLocale } from "./index.js";
import { hostLanguageTags, resolveLocale, type Locale } from "./locale.js";

/**
 * Drive i18next from the store, mirroring `theme/bootstrap.ts`.
 *
 * Two things here are not obvious from the shape.
 *
 * **The memoized `lastLocale` is required, not an optimisation.** `store.subscribe` fires on *every*
 * state change, and transcript events arrive continuously during an active session, so without it
 * each one would call `changeLanguage` and re-render the whole tree. `theme/bootstrap.ts:28` exists
 * for the same reason and says so.
 *
 * **The generation counter is a correctness fix, not bookkeeping.** Switching to `zh-CN` and then
 * straight back to `en` starts an import for Chinese and then completes English immediately, since
 * English needs no import. Without the counter the Chinese import lands *after* English and applies
 * itself, leaving the UI in a language the setting does not name -- and because `lastLocale` is
 * already `"en"`, every later notification returns early and nothing ever corrects it. The counter
 * makes the last request win and discards the rest, and doubles as the teardown guard so an import
 * still in flight cannot mutate i18next after the subscription is gone.
 */
export function startI18nBootstrap(
  store: StoreApi<SessionState>,
  opts: { tags?: readonly string[] } = {},
): () => void {
  let lastLocale: Locale | undefined;
  let generation = 0;
  let stopped = false;

  function apply(): void {
    // Tags are read per-call rather than captured once so a host language change is picked up,
    // and so a test can pass a fixed list.
    const tags = opts.tags ?? hostLanguageTags();
    const locale = resolveLocale(store.getState().locale, tags);
    if (locale === lastLocale) return;
    lastLocale = locale;

    const mine = ++generation;
    void (async () => {
      await loadLocale(locale);
      // A newer request overtook this one, or the bootstrap was torn down while the catalog was in
      // flight. Either way this result is stale and applying it would fight the current setting.
      if (stopped || mine !== generation) return;
      await applyLocale(locale);
    })().catch(() => {
      // Nothing useful to do beyond keeping the previous language. Clearing the memo lets a later
      // notification retry rather than latching the failure for the life of the process; rejection
      // is swallowed rather than left unhandled because a webview has no console anyone reads.
      if (lastLocale === locale) lastLocale = undefined;
    });
  }

  apply();
  const unsubscribe = store.subscribe(apply);

  /*
   * `system` follows the host, so the host changing has to reach us.
   *
   * `theme/bootstrap.ts` listens to `matchMedia("(prefers-color-scheme: dark)")` for exactly this
   * reason; `languagechange` is the locale's equivalent, and leaving it out meant a `system` locale
   * only re-resolved when some unrelated store update happened to fire.
   */
  const onLanguageChange = (): void => apply();
  if (typeof window !== "undefined") window.addEventListener("languagechange", onLanguageChange);

  return () => {
    stopped = true;
    unsubscribe();
    if (typeof window !== "undefined") window.removeEventListener("languagechange", onLanguageChange);
  };
}
