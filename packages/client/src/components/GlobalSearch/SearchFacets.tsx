/**
 * The narrow-by rail: counts over the result set, each one clickable.
 *
 * # Why clicking edits the query text
 *
 * A facet could hold its own filter state beside the query box, and that is the version that goes
 * wrong: the user would then have two places that narrow a search and only one of them visible in
 * the thing they can copy, share, or pick out of recent searches. So a facet click appends a
 * token - `machine:studio` - and the query bar re-derives its chips from the same string. One
 * model, one place to undo it, and the URL of this feature is always the sentence on screen.
 *
 * The counts are over the *results*, never over the corpus, and {@link SearchFacets} says so in
 * words rather than leaving it implied - a truncated scan cannot answer the corpus question, and a
 * number that quietly means something narrower than it looks is the failure this whole feature is
 * trying to avoid.
 */

import { useT } from "../../i18n/index.js";
import type { Facet, Facets } from "../../search/results.js";
import { EYEBROW } from "../ui/typography.js";
import { FOCUS_RING } from "../ui/focus.js";
import { Tooltip } from "../ui/tooltip.js";

export interface SearchFacetsProps {
  facets: Facets;
  /**
   * Append a token for this facet. The key is `machine`, `in` or `from`.
   *
   * The value is the facet's `value` - an id for a machine or a conversation - never its `label`.
   * A label is a *name*, and names are resolved against the live roster (`matchSessions`) while
   * hits come off disk: a conversation that has ended, or one on a machine whose roster this client
   * has not been sent, has a name in the hit and no entry to match it to. The token would then be
   * unresolved, and `SearchPanel` refuses an unresolved token by taking the whole answer down - so
   * clicking a facet counted from the results on screen would wipe those very results. An id
   * matches first and exactly (`matchMachines`/`matchSessions` both try id before name), which is
   * also what makes two conversations sharing a title still narrow to the one that was clicked.
   */
  onApply(key: string, value: string): void;
}

function Group({
  heading,
  facets,
  tokenKey,
  onApply,
}: {
  heading: string;
  facets: readonly Facet[];
  tokenKey: string;
  onApply: SearchFacetsProps["onApply"];
}) {
  const t = useT();
  if (facets.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <span className={EYEBROW}>
        {heading}
      </span>
      <div className="flex flex-wrap gap-1">
        {facets.slice(0, 6).map((facet) => (
          <button
            key={facet.value}
            type="button"
            data-cadre-search-facet
            aria-label={t("search.facets.applyAria", { label: facet.label })}
            onClick={() => onApply(tokenKey, facet.value)}
            className={`inline-flex max-w-[18ch] items-center gap-1 rounded-full bg-secondary px-2 py-0.5 text-xs text-secondary-foreground hover:bg-accent ${FOCUS_RING}`}
          >
            <Tooltip label={facet.label} anchorClassName="min-w-0">
              <span className="min-w-0 truncate">{facet.label}</span>
            </Tooltip>
            <span className="text-muted-foreground">{facet.count}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function SearchFacets({ facets, onApply }: SearchFacetsProps) {
  const t = useT();
  const empty =
    facets.machines.length === 0 && facets.sessions.length === 0 && facets.authors.length === 0;
  if (empty) return null;
  return (
    <section data-cadre-search-facets className="flex flex-col gap-2">
      <span className="text-xs font-medium">{t("search.facets.heading")}</span>
      <Group heading={t("search.facets.machines")} facets={facets.machines} tokenKey="machine" onApply={onApply} />
      <Group heading={t("search.facets.sessions")} facets={facets.sessions} tokenKey="in" onApply={onApply} />
      <Group heading={t("search.facets.authors")} facets={facets.authors} tokenKey="from" onApply={onApply} />
      <span className="text-xs text-muted-foreground">{t("search.facets.scopeNote")}</span>
    </section>
  );
}
