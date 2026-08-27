/**
 * Global search: the shell that owns the query, runs the fan-out, and renders the answer.
 *
 * # What this component is responsible for
 *
 * Everything stateful, and nothing else. The grammar is `search/query.ts`, the fan-out is
 * `search/searchClient.ts` behind `controller.searchSessions`, and the ordering, grouping and
 * counting are `search/results.ts` - all pure, all unit-tested without React. What is left here is
 * the part that genuinely needs a component: a controlled string, one in-flight request, and the
 * decision about which of five states is on screen.
 *
 * # Three decisions worth stating
 *
 * - **The query text is the only filter state.** Facets and the scoped-open action *append tokens*
 *   rather than setting fields beside the box, so what narrows the search is always visible in the
 *   thing the user can read, re-type, or pick out of recent searches. See `SearchFacets.tsx`.
 * - **Sorting is client-side and re-sorts what is already here.** Changing sort must not re-query:
 *   the hits are in hand, a second fan-out would cost real disk on every machine, and the answer
 *   could come back *different* while claiming to be the same search re-ordered.
 * - **A partial answer says so.** `summarizeCoverage` drives a banner whenever a machine failed or
 *   truncated. Without it "3 results" from one of four machines is indistinguishable from "3
 *   results" from all four, which is the single most misleading thing this feature could do.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionSearchHitMsg } from "@cadre/protocol";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { onSearchIntent, takeSearchIntent } from "../../search/intent.js";
import { parseQuery, planSearch, type SearchRoster } from "../../search/query.js";
import type { SearchProgress } from "../../search/searchClient.js";
import {
  computeFacets,
  sortHits,
  summarizeCoverage,
  SORT_MODES,
  type SortMode,
} from "../../search/results.js";
import { SearchBar } from "./SearchBar.js";
import { SearchEmpty } from "./SearchEmpty.js";
import { SearchFacets } from "./SearchFacets.js";
import { SearchResults } from "./SearchResults.js";
import { describeTokenProblem } from "./tokenProblem.js";

/** Opening a session is a workbench call, injected so a jsdom test of this panel loads no VS Code. */
export interface SearchOpener {
  openSession(sessionId: string): Promise<void>;
}

const workbenchOpener: SearchOpener = {
  async openSession(sessionId) {
    const { openSessionEditor } = await import("../../workbench/panes.js");
    await openSessionEditor(sessionId);
  },
};

/** A value with whitespace has to be quoted or the next parse splits it into two free-text terms. */
function tokenText(key: string, value: string): string {
  return /\s/.test(value) ? `${key}:"${value}"` : `${key}:${value}`;
}

export function SearchPanel({ opener = workbenchOpener }: { opener?: SearchOpener } = {}) {
  const t = useT();
  const controller = useController();
  const machines = useSessionState((state) => state.machines);
  const sessions = useSessionState((state) => state.sessions);
  const recent = useSessionState((state) => state.recentSearches);
  const rememberSearch = useSessionState((state) => state.rememberSearch);
  const clearRecentSearches = useSessionState((state) => state.clearRecentSearches);

  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortMode>("relevant");
  const [progress, setProgress] = useState<SearchProgress | undefined>();
  const [running, setRunning] = useState(false);
  /** The query the results on screen belong to. Absent until the first search returns. */
  const [searched, setSearched] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();

  /**
   * The in-flight run, so a second search cancels the first.
   *
   * A ref rather than state: aborting must happen *during* the event handler that starts the next
   * run, and a state write would not be visible until the render after it - by which time two
   * fan-outs would be racing to call `setProgress` and the loser could land last.
   */
  const inflight = useRef<AbortController | undefined>(undefined);

  const roster = useMemo<SearchRoster>(
    () => ({
      machines: [...machines.values()].map((machine) => ({ id: machine.machineId, name: machine.name })),
      sessions: [...sessions.values()].map((session) => ({
        id: session.sessionId,
        name: session.title ?? session.name,
        machineId: session.machineId,
      })),
    }),
    [machines, sessions],
  );

  const reachable = useMemo(
    // Offline machines are excluded up front rather than left to time out: a daemon that is known
    // not to be there is not a coverage gap the user needs reporting, it is a machine they can see
    // is offline in the sidebar.
    () => [...machines.values()].filter((machine) => machine.online !== false).map((m) => m.machineId),
    [machines],
  );

  const run = useCallback(
    async (text: string) => {
      const parsed = parseQuery(text);
      const plan = planSearch(parsed, { ...roster, nowMs: Date.now() });
      /*
       * A refusal takes the previous answer down with it. Leaving it up would put a complaint about
       * *this* query above hits, a count and a coverage banner that all belong to the last one, and
       * the whole column reads as one screen.
       */
      const refuse = (message: string) => {
        setError(message);
        setProgress(undefined);
        setSearched(undefined);
      };
      if (plan.empty) {
        refuse(t("search.panel.needQuery"));
        return;
      }
      const blocked = plan.unresolved[0];
      if (blocked) {
        /*
         * A token that resolves to nothing is dropped from the request, which would *widen* the
         * search it was written to narrow: `machine:typo deploy` would go to every machine and
         * `in:typo deploy` to every conversation on them, and the results would look like an
         * answer to the sentence on screen. The chip is already marked; the run stops here and
         * names the filter rather than quietly asking a different question.
         */
        refuse(t("search.panel.unresolved", { problem: describeTokenProblem(blocked, t) }));
        return;
      }
      const targets = plan.machineIds ?? reachable;
      if (targets.length === 0) {
        refuse(t("search.panel.noMachines"));
        return;
      }
      inflight.current?.abort();
      const abort = new AbortController();
      inflight.current = abort;
      setError(undefined);
      setRunning(true);
      // Cleared, not kept: leaving the previous answer on screen under a new query would attribute
      // one search's hits to another for as long as the slowest machine takes.
      setProgress(undefined);
      setSearched(text);
      rememberSearch(text);
      try {
        const final = await controller.searchSessions(targets, plan.command, {
          signal: abort.signal,
          // Rendered as they land, so one asleep build box does not hold up the laptop's answer.
          onProgress: (snapshot) => {
            if (!abort.signal.aborted) setProgress(snapshot);
          },
        });
        if (!abort.signal.aborted) setProgress(final);
      } catch (failure) {
        // `searchAll` does not reject for a machine's sake, so anything caught here is the request
        // never having been made - a disconnected daemon, an abort - and is worth saying out loud.
        if (!abort.signal.aborted) {
          setError(failure instanceof Error ? failure.message : String(failure));
        }
      } finally {
        if (inflight.current === abort) {
          inflight.current = undefined;
          setRunning(false);
        }
      }
    },
    [controller, reachable, rememberSearch, roster, t],
  );

  /*
   * Both halves of the mailbox, for the reason `search/intent.ts` states: an intent can be
   * published before this component mounts (opening the pane is async) or after it (reopening the
   * editor does not remount, because the input's `matches()` is a type check).
   */
  useEffect(() => {
    const apply = (intent: { query: string; run: boolean }) => {
      if (intent.query.length > 0) setQuery(intent.query);
      if (intent.run && intent.query.length > 0) void run(intent.query);
    };
    const pending = takeSearchIntent();
    if (pending) apply(pending);
    return onSearchIntent(apply);
  }, [run]);

  /** Abort on unmount, or a closed panel keeps a fan-out running against every machine. */
  useEffect(() => () => inflight.current?.abort(), []);

  const unresolved = useMemo(
    () => planSearch(parseQuery(query), { ...roster, nowMs: Date.now() }).unresolved,
    [query, roster],
  );

  const hits = progress?.hits ?? [];
  const sorted = useMemo(() => sortHits(hits, sort), [hits, sort]);
  const machineName = useCallback(
    (machineId: string) => machines.get(machineId)?.name ?? machineId,
    [machines],
  );
  const facets = useMemo(
    () => computeFacets(sorted, { machineName }),
    [sorted, machineName],
  );
  const coverage = useMemo(
    () => (progress ? summarizeCoverage(progress.coverage) : undefined),
    [progress],
  );

  function appendToken(key: string, value: string): void {
    const text = tokenText(key, value);
    if (query.includes(text)) return;
    const next = `${query} ${text}`.trim();
    setQuery(next);
    void run(next);
  }

  function open(hit: SessionSearchHitMsg): void {
    void opener.openSession(hit.sessionId).catch((failure: unknown) => {
      setError(failure instanceof Error ? failure.message : String(failure));
    });
  }

  return (
    <div
      data-cadre-search-panel
      aria-label={t("search.panel.regionAria")}
      role="region"
      className="flex h-full w-full flex-col gap-2 overflow-hidden p-2"
    >
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-xs font-medium">{t("search.panel.title")}</h2>
        <label className="flex items-center gap-1 text-[10px] text-muted-foreground">
          {t("search.sort.label")}
          <select
            aria-label={t("search.sort.labelAria")}
            className="rounded border border-input bg-background px-1 py-0.5 text-[10px]"
            value={sort}
            onChange={(event) => setSort(event.target.value as SortMode)}
          >
            {SORT_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {t(`search.sort.${mode}`)}
              </option>
            ))}
          </select>
        </label>
      </div>

      <SearchBar
        value={query}
        onChange={setQuery}
        onSubmit={() => void run(query)}
        onCancel={() => inflight.current?.abort()}
        running={running}
        roster={roster}
        unresolved={unresolved}
      />

      {error ? (
        <p role="alert" aria-label={t("search.panel.errorAria")} className="text-[11px] text-destructive">
          {error}
        </p>
      ) : null}

      {coverage ? (
        <div
          data-cadre-search-coverage
          aria-label={t("search.coverage.partialAria")}
          className={`flex flex-col gap-0.5 rounded border px-2 py-1 text-[10px] ${
            coverage.partial
              ? "border-destructive/40 bg-destructive/10 text-destructive"
              : "border-border text-muted-foreground"
          }`}
        >
          <span>
            {t("search.coverage.complete", { answered: coverage.answered, total: coverage.total })}
          </span>
          {coverage.failed.length > 0 ? (
            <span>
              {t("search.coverage.failed", {
                machines: coverage.failed.map(machineName).join(", "),
              })}
            </span>
          ) : null}
          {coverage.truncated.length > 0 ? (
            <span>
              {t("search.coverage.truncated", {
                machines: coverage.truncated.map(machineName).join(", "),
              })}
            </span>
          ) : null}
          <span>{t("search.coverage.scanned", { count: coverage.scannedSessions })}</span>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {sorted.length > 0 ? (
          <div className="flex flex-col gap-3">
            <span className="text-[10px] text-muted-foreground">
              {running
                ? t("search.panel.searching")
                : sorted.length === 1
                  ? t("search.panel.resultCountOne")
                  : t("search.panel.resultCount", { count: sorted.length })}
            </span>
            <SearchFacets facets={facets} onApply={appendToken} />
            <SearchResults hits={sorted} machineName={machineName} onOpen={open} />
          </div>
        ) : running ? (
          <p className="p-2 text-xs text-muted-foreground">{t("search.panel.searching")}</p>
        ) : (
          <SearchEmpty
            {...(searched === undefined ? {} : { searched })}
            recent={recent}
            onPick={(picked) => {
              setQuery(picked);
              void run(picked);
            }}
            onClearRecent={clearRecentSearches}
          />
        )}
      </div>
    </div>
  );
}
