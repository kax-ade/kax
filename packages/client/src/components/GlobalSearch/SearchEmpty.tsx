/**
 * The two states with no results in them: never searched, and searched with nothing found.
 *
 * They are one component because they share the recent-search list, which is the only thing on
 * screen in either state that a user can *act* on - and the reason the idle state is not merely a
 * sentence. A blank panel with a hint in it teaches the syntax; a blank panel with the last ten
 * queries in it gets somebody back to yesterday's answer in one click.
 */

import { useT } from "../../i18n/index.js";

export interface SearchEmptyProps {
  /** The query that found nothing. Absent means nothing has been searched yet. */
  searched?: string;
  recent: readonly string[];
  onPick(query: string): void;
  onClearRecent(): void;
}

export function SearchEmpty({ searched, recent, onPick, onClearRecent }: SearchEmptyProps) {
  const t = useT();
  return (
    <div data-cadre-search-empty className="flex flex-col gap-4 p-2">
      <div className="flex flex-col gap-1">
        <p className="text-sm">
          {searched === undefined
            ? t("search.empty.idle")
            : t("search.empty.noResults", { query: searched })}
        </p>
        <p className="text-xs text-muted-foreground">
          {searched === undefined ? t("search.empty.idleHint") : t("search.empty.noResultsHint")}
        </p>
      </div>

      {recent.length > 0 ? (
        <section className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between">
            <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
              {t("search.empty.recentHeading")}
            </span>
            <button
              type="button"
              aria-label={t("search.empty.recentClearAria")}
              onClick={onClearRecent}
              className="text-[10px] text-muted-foreground hover:text-foreground"
            >
              {t("search.empty.recentClear")}
            </button>
          </div>
          <ul className="flex flex-col">
            {recent.map((query) => (
              <li key={query}>
                <button
                  type="button"
                  data-cadre-search-recent
                  aria-label={t("search.empty.recentApplyAria", { query })}
                  onClick={() => onPick(query)}
                  className="w-full truncate rounded px-1 py-0.5 text-left font-mono text-[11px] hover:bg-accent"
                >
                  {query}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/*
        The syntax cheat sheet, and it stays on screen in *both* empty states. A user whose query
        found nothing is exactly the user who needs to see that `from:` exists - hiding the help the
        moment a search fails is the opposite of what the moment calls for.
      */}
      <section className="flex flex-col gap-1">
        <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
          {t("search.tokens.heading")}
        </span>
        <ul className="flex flex-col gap-0.5 text-[11px] text-muted-foreground">
          <li>{t("search.tokens.machine")}</li>
          <li>{t("search.tokens.session")}</li>
          <li>{t("search.tokens.from")}</li>
          <li>{t("search.tokens.date")}</li>
          <li>{t("search.tokens.has")}</li>
          <li>{t("search.tokens.phrase")}</li>
        </ul>
      </section>
    </div>
  );
}
