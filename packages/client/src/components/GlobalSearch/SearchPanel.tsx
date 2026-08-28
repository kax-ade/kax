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
 *
 * # Where it sits, and what that costs
 *
 * Mounted in the sidebar column above the workspace title (`AppShell.tsx`), not in an editor.
 * That is a 288px column it now shares with the chat list, and the two consequences below are
 * the only reason this component knows anything about its own placement:
 *
 * - **Idle, it is a search box and nothing else.** No banner, no facets, no empty state. A panel
 *   that reserved room for results it does not have would push the chat list down the column for
 *   the whole session in exchange for a heading, and the chat list is what this column is *for*.
 * - **Busy, its results scroll inside a capped box** rather than growing without bound. The cap
 *   is what guarantees the chat list a floor no matter how many hits come back; without it a
 *   fifty-hit answer would run the workspace title and every conversation off the bottom.
 *
 * The syntax card and the recent searches are reached by *focusing the empty box*, and fold away
 * again on the next click outside the panel. That is the whole compromise: the help a first-time
 * user needs is one click into the thing they were going to click anyway, and it costs the chat
 * list nothing the rest of the time.
 *
 * **On the next click, not on blur** - the distinction is load-bearing and was found the hard way.
 * Blur fires on mousedown. A reveal that folded there would shorten this column while the button
 * the user is pressing further down it is still under their finger, the mouseup would land on
 * whatever slid into that spot, and no click would be dispatched at all. Every control in the
 * sidebar below the panel - the workspace switcher, a spawn refusal's Dismiss, a chat row - would
 * be unpressable whenever the box happened to hold the caret.
 *
 * A keyboard user leaves by tabbing and produces no click at all, so focus leaving the panel folds
 * it too - guarded, because a press moves focus as well. Both halves sit together at the
 * outside-click effect below, which is the only place worth reading them in one go.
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

export interface SearchPanelProps {
  opener?: SearchOpener;
  /**
   * Cap for the scrolling results box. A CSS length, so a test can pin it without a viewport.
   *
   * Expressed against the viewport rather than the column: the sidebar is a flex child of a
   * full-height shell, and a percentage here would resolve against a parent whose own height is
   * still being decided - which is how a results box ends up either zero-height or unbounded.
   */
  maxResultsHeight?: string;
}

export function SearchPanel({
  opener = workbenchOpener,
  maxResultsHeight = "42vh",
}: SearchPanelProps = {}) {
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
  /** Focus on the box, which is what unfolds the syntax card while the query is empty. */
  const [focused, setFocused] = useState(false);
  /** Bumped by an incoming intent, so the keybinding lands the caret in the box. */
  const [focusSignal, setFocusSignal] = useState(0);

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
      // The panel is always mounted now, so an intent has no visible effect on an empty query
      // at all. Focus is what makes `Ctrl+Shift+F` feel like opening something.
      setFocusSignal((n) => n + 1);
    };
    const pending = takeSearchIntent();
    if (pending) apply(pending);
    return onSearchIntent(apply);
  }, [run]);

  /*
   * Two ways out of the reveal, because there are two ways to leave a panel and they want opposite
   * timing. Both live here; `onBlur` on the root element below is the keyboard half.
   *
   * # Pointer: the completed click, in the capture phase
   *
   * Not blur. Blur fires on mousedown, so folding there would shorten this column while the control
   * being pressed further down it is still under the pointer - the mouseup would land on whatever
   * slid up into that spot and no click would be dispatched at all. `click` is one dispatch over a
   * path the browser fixed before any listener ran, so collapsing during it cannot steal the press.
   *
   * **Capture rather than bubble**, and each half of that is a defect avoided:
   *
   * - A bubble listener never runs if anything on the way up calls `stopPropagation`, which menus,
   *   rows and drag handles routinely do - and the panel would then stay unfolded for good.
   * - React's own delegated handler runs *before* a bubble listener on `window`. A click inside the
   *   panel that unmounts its own button - Clear does exactly that - would reach a bubble listener
   *   with a target no longer under `root`, and be misread as a click outside.
   *
   * Collapsing from capture is still safe for the click it precedes: `setFocused` is batched and
   * flushed in a microtask, so the DOM does not move until the whole dispatch is over.
   *
   * # Keyboard: focus leaving the panel
   *
   * Tabbing out fires no click at all, so without the `onBlur` half the reveal would sit open over
   * the chat list for the rest of the session for anyone who never reaches for a mouse. It is
   * guarded by `pressing`, because a pointer press moves focus too - and that press is the exact
   * case the paragraphs above exist to keep away from mousedown.
   */
  const root = useRef<HTMLDivElement>(null);
  /** True between pointerdown and pointerup, so the keyboard half can tell itself from a press. */
  const pressing = useRef(false);
  useEffect(() => {
    if (!focused) return;
    const onClick = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Node && root.current?.contains(target)) return;
      setFocused(false);
    };
    const down = () => {
      pressing.current = true;
    };
    const up = () => {
      pressing.current = false;
    };
    window.addEventListener("click", onClick, true);
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    // `pointercancel` as well: a press that turns into a scroll or leaves the window never
    // releases, and a `pressing` stuck true would silently disable the keyboard half above.
    window.addEventListener("pointercancel", up, true);
    return () => {
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
    };
  }, [focused]);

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

  /*
   * Is there anything to show below the box?
   *
   * `searched` is in the list because a search that returned nothing must still say so - without
   * it, "no results" would fold the panel back to a bare box and read as though the query had
   * never run. The focused-and-empty case is the reveal, and it is deliberately not conditioned
   * on there being any recent searches: `SearchEmpty` also carries the syntax card, which is the
   * one thing a user who has never searched here needs and the one state with no history.
   */
  const showBelow =
    running ||
    progress !== undefined ||
    error !== undefined ||
    searched !== undefined ||
    (focused && query.length === 0);

  return (
    <div
      ref={root}
      /*
       * The keyboard half of the fold-away. `onBlur` is `focusout`, so it bubbles and this one
       * handler covers every control in the panel; `relatedTarget` is what is *gaining* focus, which
       * is how a Tab landing on a recent search is told from one leaving for the chat list.
       *
       * Skipped entirely while a pointer is down - see the effect above. A press moves focus as
       * well, and folding on that focus move is the mousedown defect wearing a different name.
       */
      onBlur={(event) => {
        if (pressing.current) return;
        const next = event.relatedTarget;
        if (next instanceof Node && root.current?.contains(next)) return;
        setFocused(false);
      }}
      data-cadre-search-panel
      aria-label={t("search.panel.regionAria")}
      role="region"
      className="flex w-full shrink-0 flex-col gap-1.5 border-b border-border px-2 py-2"
    >
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-xs font-medium">{t("search.panel.title")}</h2>
        {/* Only when there is an order to change. An idle column should not carry a control
            whose every option sorts the same nothing. */}
        {sorted.length > 0 ? (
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
        ) : null}
      </div>

      <SearchBar
        value={query}
        onChange={setQuery}
        onSubmit={() => void run(query)}
        onCancel={() => inflight.current?.abort()}
        running={running}
        roster={roster}
        unresolved={unresolved}
        onFocused={() => setFocused(true)}
        focusSignal={focusSignal}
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

      {/*
        Capped and scrolling, which is the promise this column makes to the chat list below it. The
        height is a style rather than a class because it is a prop: a caller (and a test) has to be
        able to pin it, and Tailwind cannot generate a class from a value it never sees.
      */}
      {showBelow ? (
        <div className="overflow-y-auto" style={{ maxHeight: maxResultsHeight }}>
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
      ) : null}
    </div>
  );
}
