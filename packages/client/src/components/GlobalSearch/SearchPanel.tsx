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
 * # Where it sits
 *
 * On its own page in the editor area, opened from the sidebar's workspace nav
 * (`components/WorkspaceNav.tsx`) and framed by `workspacePages/WorkspacePageHost.tsx`. The page
 * carries the title and the close button, so this component starts at the query box.
 *
 * It used to live in the 288px sidebar column above the workspace title, and almost everything
 * delicate about it was a consequence of that: the syntax card and the recent searches were folded
 * away behind a focused box, unfolded on focus, folded again on a completed click elsewhere read
 * from the capture phase, with a `pressing` ref to tell a keyboard exit from a pointer press - all
 * so the panel could not steal height from the chat list, and none of it visible to a user who
 * simply wanted to read the grammar. On a page there is room, so **there is no fold**: the syntax
 * card, the facets and the results are always where they are, and the results scroll in the page's
 * own body rather than inside a capped box that owed the chat list a floor.
 *
 * If you are reintroducing something like the fold, read what it cost first (git, PR #470, the
 * deleted `onFocused` half of `SearchBar`): blur fires on mousedown, and a panel that collapses
 * there shortens the column between mousedown and mouseup, so the click the user was making is
 * never dispatched at all.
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";
import { SearchBar } from "./SearchBar.js";
import { SearchEmpty } from "./SearchEmpty.js";
import { SearchFacets } from "./SearchFacets.js";
import { SearchResults } from "./SearchResults.js";
import { describeTokenProblem } from "./tokenProblem.js";
import { useAutomatedFilter } from "../use-automated-filter.js";
import { hiddenSessionIds } from "../../store/automated.js";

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
}

export function SearchPanel({ opener = workbenchOpener }: SearchPanelProps = {}) {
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
   * The last search was stopped by the user rather than finished.
   *
   * Its own flag because "stopped" and "found nothing" are different answers and the code path is
   * the same one: `searchAll` never rejects for a machine's sake, so an abort simply resolves with
   * no hits, `searched` is still set, and the empty state would announce "Nothing matched deploy" -
   * a claim about the user's history that nobody ever checked.
   */
  const [stopped, setStopped] = useState(false);
  /** Bumped by an incoming intent, so the keybinding lands the caret in the box. */
  const [focusSignal, setFocusSignal] = useState(0);
  /**
   * Bumped whenever a search starts, so the bar's search-options popup gets out of the way.
   *
   * Here rather than in the bar because `run` has four callers and only one of them is the bar's
   * own Enter: an intent, a facet click and a recent-search pick all start a search from outside
   * that component. The scoped action is the one that makes it load-bearing - it runs a search
   * *and* focuses the box, and focus is what opens the popup, so without this the filter list would
   * cover the results the same gesture had just gone to fetch.
   */
  const [dismissSignal, setDismissSignal] = useState(0);

  /**
   * The in-flight run, so a second search cancels the first.
   *
   * A ref rather than state: aborting must happen *during* the event handler that starts the next
   * run, and a state write would not be visible until the render after it - by which time two
   * fan-outs would be racing to call `setProgress` and the loser could land last.
   */
  const inflight = useRef<AbortController | undefined>(undefined);
  // Read by `run` without rebuilding it: whether the list is hiding agents' runs (#977).
  const automated = useAutomatedFilter();
  const automatedRef = useRef(automated);
  automatedRef.current = automated;

  /**
   * What a name in the query is resolved against: the live roster, plus the conversations the
   * results on screen came out of.
   *
   * The union is not a nicety. Hits are read off each machine's *disk* and the store's session list
   * is what is *running*, so a conversation that ended last week has hits here and no roster entry
   * at all. Every one of those is a facet in the rail below, and clicking one appends `in:<id>` - a
   * token this panel wrote itself, naming a conversation it is displaying. Resolved against the
   * live roster alone that token finds nothing, and an unresolved token takes the whole answer down
   * (`refuse`): the single gesture the facet rail exists for would wipe the results it counted.
   *
   * Keyed by id with the store first, so a live session keeps the title the rest of the app shows
   * it under rather than whatever name was on disk when the hit was written.
   */
  const roster = useMemo<SearchRoster>(() => {
    const found = new Map<string, { id: string; name?: string; machineId?: string }>();
    for (const session of sessions.values()) {
      found.set(session.sessionId, {
        id: session.sessionId,
        ...(session.title ?? session.name ? { name: session.title ?? session.name } : {}),
        ...(session.machineId === undefined ? {} : { machineId: session.machineId }),
      });
    }
    for (const hit of progress?.hits ?? []) {
      if (found.has(hit.sessionId)) continue;
      found.set(hit.sessionId, {
        id: hit.sessionId,
        ...(hit.sessionName === undefined ? {} : { name: hit.sessionName }),
        machineId: hit.machineId,
      });
    }
    return {
      machines: [...machines.values()].map((machine) => ({ id: machine.machineId, name: machine.name })),
      sessions: [...found.values()],
    };
  }, [machines, sessions, progress]);

  const reachable = useMemo(
    // Offline machines are excluded up front rather than left to time out: a daemon that is known
    // not to be there is not a coverage gap the user needs reporting, it is a machine they can see
    // is offline in the sidebar.
    () => [...machines.values()].filter((machine) => machine.online !== false).map((m) => m.machineId),
    [machines],
  );

  const run = useCallback(
    async (text: string) => {
      // Before the refusal branches, not after: a query the planner turns away still replaces the
      // popup with an explanation, and a filter list left open over that reads as an offer to fix
      // it with a filter - which is the one thing that would not help.
      setDismissSignal((n) => n + 1);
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
        setStopped(false);
      };
      /*
       * Unresolved before empty, and the order is the whole of the diagnosis.
       *
       * A filter that resolves to nothing contributes nothing to the command, so a query which is
       * *only* that filter - `machine:typo` on its own - comes back from the planner marked `empty`
       * as well as `unresolved`. Testing `empty` first answers it with "type a word to look for",
       * which is advice about a box the user has already typed in, and never mentions the one fact
       * that matters: there is no machine by that name. The narrower, truer complaint goes first.
       */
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
      if (plan.empty) {
        refuse(t("search.panel.needQuery"));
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
      setStopped(false);
      setRunning(true);
      // Cleared, not kept: leaving the previous answer on screen under a new query would attribute
      // one search's hits to another for as long as the slowest machine takes.
      setProgress(undefined);
      setSearched(text);
      rememberSearch(text);
      try {
        // The daemon leaves hidden sessions out *before* its limit (#977), so the reader's own
        // conversations are not crowded off the page by agents' runs; the hit filter below still
        // applies for a daemon older than the field.
        const command = automatedRef.current.show ? plan.command : { ...plan.command, excludeAutomated: true };
        const final = await controller.searchSessions(targets, command, {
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

  /** Abort on unmount, or a closed panel keeps a fan-out running against every machine. */
  useEffect(() => () => inflight.current?.abort(), []);

  const unresolved = useMemo(
    () => planSearch(parseQuery(query), { ...roster, nowMs: Date.now() }).unresolved,
    [query, roster],
  );

  // Memoised so that "no hits yet" is one array rather than a new one each render, which would
  // re-run the sort below on every render.
  //
  // Hits in a session the list is hiding (#977) are left out with it, so a search does not bring
  // back the agents' runs the setting put away; a hit in a session the store has never heard of is
  // kept, because nothing classified it.
  const hidden = useMemo(() => hiddenSessionIds(sessions.values(), automated), [sessions, automated]);
  const hits = useMemo(
    () => (progress?.hits ?? []).filter((hit) => !hidden.has(hit.sessionId)),
    [progress?.hits, hidden],
  );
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

  /**
   * The Stop button. Ends the fan-out and says so, rather than letting it read as "nothing found".
   *
   * The flag is set here rather than in the `catch`: `searchAll` resolves on an abort instead of
   * rejecting - a cancelled machine is a `failed` coverage row, by design - so the catch never runs
   * and there is nowhere down there to learn that a person pressed the button.
   */
  function stop(): void {
    if (!inflight.current) return;
    inflight.current.abort();
    setStopped(true);
  }

  /**
   * Empty the box and everything under it.
   *
   * The answer goes with the text because there is no longer a query on screen for it to belong to.
   * Leaving it would put a result count, a facet rail and a coverage banner beneath an empty box,
   * and the whole column reads as one screen - so those numbers would look like an answer to
   * nothing. The in-flight run is aborted for the sharper version of the same problem: it would
   * otherwise land its results *after* the clear and repopulate the panel by itself.
   */
  function clear(): void {
    inflight.current?.abort();
    setQuery("");
    setProgress(undefined);
    setSearched(undefined);
    setError(undefined);
    setStopped(false);
  }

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
      className="flex h-full w-full flex-col gap-2 px-3 py-2"
    >
      {/* No heading of its own: `WorkspacePageHost` draws the page's title above this, and two
          renderings of "Search all chats" one under the other read as two panels. */}
      {sorted.length > 0 ? (
        <label className="flex items-center justify-end gap-1 text-2xs text-muted-foreground">
          {t("search.sort.label")}
          <Select value={sort} onValueChange={(next) => setSort(next as SortMode)}>
            {/* `text-2xs` and `h-6`, because this whole line is a footnote above the results and
                the shared `xs` size is a step louder than that. `text-foreground` against the
                `text-muted-foreground` on the label around it: the word "Sort" is chrome and the
                chosen mode is the value, and the value is what a reader is checking. */}
            <SelectTrigger
              size="xs"
              className="h-6 text-2xs text-foreground"
              aria-label={t("search.sort.labelAria")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SORT_MODES.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {t(`search.sort.${mode}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
      ) : null}

      <SearchBar
        value={query}
        onChange={setQuery}
        onSubmit={() => void run(query)}
        onCancel={stop}
        onClear={clear}
        running={running}
        roster={roster}
        unresolved={unresolved}
        focusSignal={focusSignal}
        dismissSignal={dismissSignal}
      />

      {error ? (
        <p role="alert" aria-label={t("search.panel.errorAria")} className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {coverage ? (
        <div
          data-cadre-search-coverage
          aria-label={t("search.coverage.partialAria")}
          className={`flex flex-col gap-0.5 rounded-md border px-2 py-1 text-xs ${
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
        The page's scroller. No cap and no `showBelow` gate: on a page the syntax card and the
        recent searches are simply visible, which is what removes the fold this panel used to need.
        `min-h-0` is what makes the *body* scroll rather than the column grow past the page.
      */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {sorted.length > 0 ? (
          <div className="flex flex-col gap-3">
            <span role="status" className="text-xs text-muted-foreground">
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
          <p role="status" className="p-2 text-xs text-muted-foreground">{t("search.panel.searching")}</p>
        ) : (
          <SearchEmpty
            {...(searched === undefined ? {} : { searched })}
            stopped={stopped}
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
