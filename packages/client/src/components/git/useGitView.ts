/**
 * What the git sections of the Summary card read, and when they re-read it (#1063).
 *
 * One store per session, module-level and shared, so the wide card and the popover - and a re-render
 * of either - make **one** daemon round trip between them rather than one per mount. It is a
 * `useSyncExternalStore` rather than a `useState` in the card for the same reason the subagent list
 * is shared: the git sections and the right panel's diff both need the same answer, and two `git`
 * invocations for one question is the shape of bug that ends with two answers.
 *
 * # When it reads
 *
 * On the first mount of a session's card, and again on **every** mount (a reopen, a chat switch
 * back): the held answer paints immediately and the read behind it replaces it, so a section cannot
 * be frozen on an answer the engine no longer gives -- see the revalidation note on
 * `useGitSummary`. Plus whenever the reader asks (`refresh`). Not on every transcript event: an
 * agent editing files does not change the branch or the commit list, and a `git log` per tool call
 * would be the daemon reading the checkout hundreds of times a turn for an answer that has not
 * moved. The uncommitted-change counts are the one part that *does* go stale while the agent works,
 * which is what the refresh control is for; a stale count that the reader can refresh beats a
 * background poll nobody asked for.
 *
 * # Why the remote read is separate
 *
 * `vcs.remote` may run `gh`, which is slow and may not be installed. Keeping it in its own store
 * means the branch, commits and changes draw the moment `vcs.summary` answers, and the Issues and
 * Pull requests sections fill in behind them - or never, without holding anything else up.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { VcsDiffResultMsg, VcsRemoteResultMsg, VcsSummaryResultMsg } from "@cadre/protocol";
import { useController } from "../../react/context.js";
import { repoSummary, type RepoView } from "./gitModel.js";

/**
 * Where a read has got to.
 *
 * A revalidation sets `loading` **while the previous `repo` is still held**, and the sections paint
 * from `repo` rather than from `load` -- so the held answer stays on screen until the read replaces
 * it, and "updating" is never a blank box. `loading` with no `repo` at all is the first read of a
 * session, which is the one case that says "Reading git…".
 */
export type GitLoad = "idle" | "loading" | "ready" | "failed";

export interface GitState {
  readonly load: GitLoad;
  /** The repository, when the session's folder is one. */
  readonly repo?: RepoView | undefined;
  /** The daemon answered: the folder is not inside a git repository. An answer, not a failure. */
  readonly notRepo: boolean;
  /** The daemon refused, or `git` failed. Rendered in the section rather than thrown. */
  readonly error?: string | undefined;
}

/** GitHub coordinates and the best-effort PR list, read separately from the repository itself. */
export interface GitRemoteState {
  readonly load: GitLoad;
  readonly github?: { owner: string; repo: string } | undefined;
  readonly prs?: readonly { number: number; title: string; branch?: string | undefined; url: string }[] | undefined;
  /** `gh` is absent, unauthenticated or failed. The sections are hidden rather than shown empty. */
  readonly unavailable?: string | undefined;
  /** Issues the forge confirmed among {@link referencedNumbers}. Absent when it was not asked. */
  readonly issues?: readonly { number: number; title: string; url: string; state?: string | undefined }[] | undefined;
  /** The `#N` the branch's recent commit subjects carry - references, checked or not. */
  readonly referencedNumbers?: readonly number[] | undefined;
  /** Why the forge could not be asked about the references. */
  readonly issuesUnavailable?: string | undefined;
}

const IDLE: GitState = { load: "idle", notRepo: false };
const REMOTE_IDLE: GitRemoteState = { load: "idle" };

interface Entry<T> {
  state: T;
  /** A read is in flight, so a second caller joins it rather than starting another. */
  inflight: boolean;
  listeners: Set<() => void>;
}

const summaries = new Map<string, Entry<GitState>>();
const remotes = new Map<string, Entry<GitRemoteState>>();

function entryOf<T>(map: Map<string, Entry<T>>, key: string, idle: T): Entry<T> {
  let entry = map.get(key);
  if (entry === undefined) {
    entry = { state: idle, inflight: false, listeners: new Set() };
    map.set(key, entry);
  }
  return entry;
}

function publish<T>(entry: Entry<T>, state: T): void {
  entry.state = state;
  for (const listener of entry.listeners) listener();
}

function subscribe<T>(entry: Entry<T>, listener: () => void): () => void {
  entry.listeners.add(listener);
  return () => entry.listeners.delete(listener);
}

/** Forget a session's git state. Tests only: the maps are module state and outlive a render. */
export function resetGitView(): void {
  summaries.clear();
  remotes.clear();
}

/** How the fetches reach the daemon. Injected so the store is testable without a controller. */
export interface GitReader {
  readVcsSummary(sessionId: string): Promise<VcsSummaryResultMsg>;
  readVcsRemote(sessionId: string): Promise<VcsRemoteResultMsg>;
}

/**
 * Re-read the remote when the branch underneath it moved.
 *
 * The remote read keys on the session id, but what it *describes* -- the open pull requests, the
 * issues the branch's commits reference -- is the branch's. Revalidating the summary on mount can
 * therefore leave a fresh Branch line beside the previous branch's PRs, two sections visibly
 * disagreeing until someone presses Refresh. The branch is the cheapest thing to compare:
 * `prs[].branch` is the branch `gh` answered for.
 *
 * **Only a branch that actually differs pays for `gh`.** This is not "force the remote on every
 * mount" -- that would run a network call on every card open, where `gh` may be slow or hung. Here
 * the call happens only when the summary names a branch the remote answer does not, which is
 * exactly the case that was about to paint a contradiction. A summary with no repository, or a
 * remote with no pull requests to contradict, is left alone.
 * (Raised by an independent review.)
 */
function reloadRemoteIfBranchMoved(reader: GitReader, sessionId: string, repo: RepoView | undefined): void {
  const answered = remotes.get(sessionId)?.state.prs?.[0]?.branch;
  if (repo === undefined || answered === undefined || answered === repo.branch) return;
  void loadRemote(reader, sessionId, true);
}

async function loadSummary(reader: GitReader, sessionId: string, force: boolean): Promise<void> {
  const entry = entryOf(summaries, sessionId, IDLE);
  if (entry.inflight) return;
  /*
    **`failed` is not an answer to cache** (#1063, raised by an independent review). Skipping a
    non-forced load once one has completed is what keeps a card from re-reading git on every render;
    but a *failure* is the one state that must be retried, because the way out of it is closing and
    reopening the card - and an earlier cut made that permanent, so a daemon that was briefly
    unreachable left the section dead for the rest of the session with no way to ask again.
  */
  if (!force && entry.state.load !== "idle" && entry.state.load !== "failed") return;
  entry.inflight = true;
  publish(entry, { ...entry.state, load: "loading" });
  try {
    const result = await reader.readVcsSummary(sessionId);
    const repo = repoSummary(result);
    // Before the summary lands, so the two sections never paint the old branch's PRs beside the new
    // branch's line - not even for one frame.
    reloadRemoteIfBranchMoved(reader, sessionId, repo);
    publish(entry, {
      load: "ready",
      ...(repo === undefined ? {} : { repo }),
      notRepo: result.notRepo === true,
      ...(result.error === undefined ? {} : { error: result.error }),
    });
  } catch (error) {
    publish(entry, { load: "failed", notRepo: false, error: message(error) });
  } finally {
    entry.inflight = false;
  }
}

async function loadRemote(reader: GitReader, sessionId: string, force = false): Promise<void> {
  const entry = entryOf(remotes, sessionId, REMOTE_IDLE);
  if (entry.inflight) return;
  if (!force && entry.state.load !== "idle" && entry.state.load !== "failed") return;
  entry.inflight = true;
  publish(entry, { ...entry.state, load: "loading" });
  try {
    const result = await reader.readVcsRemote(sessionId);
    publish(entry, {
      load: "ready",
      ...(result.github === undefined ? {} : { github: result.github }),
      ...(result.prs === undefined ? {} : { prs: result.prs }),
      ...(result.unavailable === undefined ? {} : { unavailable: result.unavailable }),
      ...(result.issues === undefined ? {} : { issues: result.issues }),
      ...(result.referencedNumbers === undefined ? {} : { referencedNumbers: result.referencedNumbers }),
      ...(result.issuesUnavailable === undefined ? {} : { issuesUnavailable: result.issuesUnavailable }),
    });
  } catch (error) {
    publish(entry, { load: "failed", unavailable: message(error) });
  } finally {
    entry.inflight = false;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The session's git state, plus a way to re-read it. */
export function useGitSummary(sessionId: string, enabled: boolean): { state: GitState; refresh: () => void } {
  const controller = useController();
  const reader = useMemo<GitReader>(
    () => ({
      readVcsSummary: (id) => controller.readVcsSummary(id),
      readVcsRemote: (id) => controller.readVcsRemote(id),
    }),
    [controller],
  );
  const state = useSyncExternalStore(
    useCallback(
      (listener: () => void) => subscribe(entryOf(summaries, sessionId, IDLE), listener),
      [sessionId],
    ),
    () => entryOf(summaries, sessionId, IDLE).state,
    () => entryOf(summaries, sessionId, IDLE).state,
  );
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  /*
    **Mount revalidates; the paint is the cache.** `loadSummary(…, false)` returns early for an
    answer already held, so without a second call a section read *once* is frozen for the life of
    the page -- and the maps are module state, so a daemon replaced underneath (a dev restart, a
    remote upgrade, a machine going away and back) never shows up. The owner met exactly that: a card
    first read against a daemon older than #1141 showed the branch's commits under "Commits", and
    reconnecting to a daemon that sends `sessionCommits` changed nothing on screen until Refresh.

    `loadSummary(…, true)` writes the same entry, so the held answer paints immediately and is
    replaced when the read lands. It is forced rather than guarded on an age, because the *event* is
    a fresh mount (opening the card, or opening the chat) and that is already the bounded frequency:
    a reader who leaves the card open and idle reads no more than before. The **summary** is what is
    revalidated, not the remote: `gh` is a network call and a hung-up `gh` should not be paid on
    every open, while the branch, its commits and its changes -- everything the reported staleness
    was about -- are this read. A branch that moved under a stale `gh` answer is what the Refresh
    control already covers, and it re-reads both.
  */
  useEffect(() => {
    if (!enabled) return;
    void loadSummary(reader, sessionId, true);
  }, [enabled, reader, sessionId]);
  /*
    **A refresh re-reads the remote as well.** The branch can change under the card - a session that
    checks out another branch has different pull requests - and the remote read keys on the session
    id alone, which does not change when the branch does. Refreshing only the summary would leave
    branch B on screen beside branch A's PRs. (Raised by an independent review.)
  */
  const refresh = useCallback(() => {
    if (!enabled) return;
    void loadSummary(reader, sessionId, true);
    void loadRemote(reader, sessionId, true);
  }, [enabled, reader, sessionId]);
  return { state, refresh };
}

/**
 * The session's GitHub coordinates and open PRs, read only once the caller knows the session has a
 * repository at all - there is no point asking about a remote in a folder that has no git.
 */
export function useGitRemote(sessionId: string, enabled: boolean): GitRemoteState {
  const controller = useController();
  const reader = useMemo<GitReader>(
    () => ({
      readVcsSummary: (id) => controller.readVcsSummary(id),
      readVcsRemote: (id) => controller.readVcsRemote(id),
    }),
    [controller],
  );
  const state = useSyncExternalStore(
    useCallback(
      (listener: () => void) => subscribe(entryOf(remotes, sessionId, REMOTE_IDLE), listener),
      [sessionId],
    ),
    () => entryOf(remotes, sessionId, REMOTE_IDLE).state,
    () => entryOf(remotes, sessionId, REMOTE_IDLE).state,
  );
  useEffect(() => {
    if (!enabled) return;
    void loadRemote(reader, sessionId);
  }, [enabled, reader, sessionId]);
  return state;
}

/** Which question the held answer answers. A result without one is not shown. */
export interface DiffState {
  readonly load: GitLoad;
  /** The `sessionId`+`target` the result belongs to - see {@link useGitDiff}. */
  readonly key?: string;
  readonly result?: VcsDiffResultMsg;
  readonly error?: string;
}

/**
 * One `vcs.diff` answer, for the given session and target.
 *
 * # The answer carries the question it answers
 *
 * `state.key` exists because effects run *after* render. Without it the render that first shows a
 * new target still holds the previous target's result, and the pane paints that diff under the new
 * label for a frame - a commit's subject over another commit's patch. So the key is stored with the
 * result and the caller is handed `undefined` until the two agree; the loading state covers that
 * frame instead, which is the honest thing for a pane to say while it is fetching.
 * (Raised by an independent review.)
 *
 * # A failure is a state, not a throw
 *
 * Carried in the value so the pane can say what happened in the place the diff would have been,
 * rather than the caller having to catch it around a render.
 */
export function useGitDiff(
  sessionId: string,
  target: string,
  enabled: boolean,
  revision = 0,
): { load: GitLoad; result?: VcsDiffResultMsg; error?: string } {
  const controller = useController();
  const key = `${sessionId}\u0000${target}\u0000${revision}`;
  const [state, setState] = useState<DiffState>({ load: "idle" });
  useEffect(() => {
    if (!enabled || target === "") return undefined;
    let live = true;
    setState({ load: "loading", key });
    void controller
      .readVcsDiff(sessionId, target)
      .then((result) => {
        if (live) setState({ load: "ready", key, result });
      })
      .catch((error: unknown) => {
        if (live) setState({ load: "failed", key, error: message(error) });
      });
    return () => {
      live = false;
    };
  }, [controller, sessionId, target, key, enabled]);
  return visibleDiff(state, key, target);
}

/**
 * Which of the held answer and the question on screen to hand back.
 *
 * A function rather than two lines in the hook because it is the *decision* and it has to be
 * testable on its own: a test can only observe the hook through `act()`, which flushes effects, so
 * the one render this exists for - the render that has the new target and the old answer - is
 * exactly the render a hook test cannot see. Testing it through the hook would report green with
 * the key check deleted. (This was measured, not assumed.)
 */
export function visibleDiff(
  state: DiffState,
  key: string,
  target: string,
): { load: GitLoad; result?: VcsDiffResultMsg; error?: string } {
  if (state.key !== key) return { load: target === "" ? "idle" : "loading" };
  return {
    load: state.load,
    ...(state.result === undefined ? {} : { result: state.result }),
    ...(state.error === undefined ? {} : { error: state.error }),
  };
}
