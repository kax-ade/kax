/**
 * The two states with no results in them: never searched, and searched with nothing found.
 *
 * They are one component because they share the recent-search list, which is the only thing on
 * screen in either state that a user can *act* on - and the reason the idle state is not merely a
 * sentence. A blank panel with a hint in it teaches the syntax; a blank panel with the last ten
 * queries in it gets somebody back to yesterday's answer in one click.
 */

import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";
import { EYEBROW } from "../ui/typography.js";
import { FOCUS_RING_ROW } from "../ui/focus.js";

export interface SearchEmptyProps {
  /** The query that found nothing. Absent means nothing has been searched yet. */
  searched?: string;
  /**
   * The search was stopped rather than finished, so there is no "nothing found" to report.
   *
   * A third state and not a shade of the second, because the two say opposite things about the
   * user's history: "nothing matched" is a claim that the words are not there, and a stopped scan
   * never got far enough to make it. Saying it anyway is the failure this whole feature is built
   * around avoiding - the reader believes it and stops looking.
   */
  stopped?: boolean;
  recent: readonly string[];
  onPick(query: string): void;
  onClearRecent(): void;
}

export function SearchEmpty({
  searched,
  stopped = false,
  recent,
  onPick,
  onClearRecent,
}: SearchEmptyProps) {
  const t = useT();
  const state = stopped ? "stopped" : searched === undefined ? "idle" : "none";
  return (
    <div data-cadre-search-empty className="flex flex-col gap-4 p-2">
      <div className="flex flex-col gap-1">
        <p className="text-sm">
          {state === "idle"
            ? t("search.empty.idle")
            : state === "stopped"
              ? t("search.empty.stopped")
              : t("search.empty.noResults", { query: searched ?? "" })}
        </p>
        <p className="text-xs text-muted-foreground">
          {state === "idle"
            ? t("search.empty.idleHint")
            : state === "stopped"
              ? t("search.empty.stoppedHint", { query: searched ?? "" })
              : t("search.empty.noResultsHint")}
        </p>
      </div>

      {recent.length > 0 ? (
        <section className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between">
            <span className={EYEBROW}>
              {t("search.empty.recentHeading")}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-label={t("search.empty.recentClearAria")}
              onClick={onClearRecent}
              className="text-muted-foreground hover:text-foreground"
            >
              {t("search.empty.recentClear")}
            </Button>
          </div>
          <ul className="flex flex-col">
            {recent.map((query) => (
              <li key={query}>
                <button
                  type="button"
                  data-cadre-search-recent
                  aria-label={t("search.empty.recentApplyAria", { query })}
                  onClick={() => onPick(query)}
                  className={`w-full truncate rounded-md px-1 py-0.5 text-left font-mono text-xs hover:bg-accent ${FOCUS_RING_ROW}`}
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
        <span className={EYEBROW}>
          {t("search.tokens.heading")}
        </span>
        <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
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
