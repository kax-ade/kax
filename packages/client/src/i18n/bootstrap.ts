import type { StoreApi } from "zustand/vanilla";
import type { SessionState } from "../store/store.js";
import { changeLocale } from "./index.js";
import { hostLanguageTags, resolveLocale, type Locale } from "./locale.js";

/**
 * Drive i18next from the store, mirroring `theme/bootstrap.ts`.
 *
 * The memoized `lastLocale` is not an optimisation detail -- it is required. `store.subscribe`
 * fires on *every* state change, and transcript events arrive continuously during an active
 * session, so without it each one would call `changeLanguage` and re-render the whole tree.
 * `theme/bootstrap.ts:28` exists for the same reason and says so.
 */
export function startI18nBootstrap(
  store: StoreApi<SessionState>,
  opts: { tags?: readonly string[] } = {},
): () => void {
  let lastLocale: Locale | undefined;

  function apply(): void {
    // Tags are read per-call rather than captured once so a host language change is picked up,
    // and so a test can pass a fixed list.
    const tags = opts.tags ?? hostLanguageTags();
    const locale = resolveLocale(store.getState().locale, tags);
    if (locale === lastLocale) return;
    lastLocale = locale;
    // Fire-and-forget: the catalog import is async, and there is nothing useful to do on failure
    // beyond keeping the previous language, which is what happens. Rejection is swallowed rather
    // than left unhandled so a missing chunk cannot surface as an unhandled rejection in a webview
    // that has no console anyone reads.
    void changeLocale(locale).catch(() => {
      // Allow a later attempt to retry this locale rather than latching the failure forever.
      if (lastLocale === locale) lastLocale = undefined;
    });
  }

  apply();
  return store.subscribe(apply);
}
