/**
 * Ordering, grouping and counting over a merged result set. Pure, so it is table-tested.
 *
 * All three are cross-machine operations, which is what makes them worth isolating: hits arrive as
 * *N* independent replies, and every one of these functions is a place where treating those replies
 * as one homogeneous list would be quietly wrong.
 */

import type { SessionSearchHitMsg } from "@cadre/protocol";
import type { MachineCoverage } from "./searchClient.js";

export const SORT_MODES = ["relevant", "newest", "oldest"] as const;
export type SortMode = (typeof SORT_MODES)[number];

/**
 * Sort a merged result set.
 *
 * Relevance is the interesting one. `search.ts` is explicit that a hit's `score` is comparable only
 * within one reply from one machine — the daemons scan different histories and weight against their
 * own corpus — so comparing raw scores across machines would rank whichever machine has the most
 * verbose transcripts to the top of every search. Each machine's scores are therefore normalized to
 * its own maximum first, which makes the number mean "how good is this hit *for that machine*" and
 * puts the best of each side by side. Ties fall back to newest, so the order is total and stable.
 */
export function sortHits(
  hits: readonly SessionSearchHitMsg[],
  mode: SortMode,
): SessionSearchHitMsg[] {
  const out = [...hits];
  if (mode === "newest") return out.sort((a, b) => cmpTs(b, a) || cmpId(a, b));
  if (mode === "oldest") return out.sort((a, b) => cmpTs(a, b) || cmpId(a, b));

  const best = new Map<string, number>();
  for (const hit of hits) {
    best.set(hit.machineId, Math.max(best.get(hit.machineId) ?? 0, hit.score));
  }
  const relative = (hit: SessionSearchHitMsg) => {
    const max = best.get(hit.machineId) ?? 0;
    // A machine whose every score is zero (or negative, which nothing should send but nothing
    // forbids) has no ranking of its own to preserve; leaving it at its raw score keeps it ordered
    // among its own hits rather than dividing by zero and sorting on NaN.
    return max > 0 ? hit.score / max : hit.score;
  };
  return out.sort((a, b) => relative(b) - relative(a) || cmpTs(b, a) || cmpId(a, b));
}

const cmpTs = (a: SessionSearchHitMsg, b: SessionSearchHitMsg) => a.ts.localeCompare(b.ts);

/** Last-resort tiebreak, so two hits with the same timestamp keep one order between renders. */
const cmpId = (a: SessionSearchHitMsg, b: SessionSearchHitMsg) =>
  a.sessionId.localeCompare(b.sessionId) ||
  (a.seq ?? 0) - (b.seq ?? 0) ||
  a.excerpt.localeCompare(b.excerpt);

/** One session's worth of hits, in the order the sort left them. */
export interface HitGroup {
  readonly key: string;
  readonly sessionId: string;
  readonly machineId: string;
  readonly vendor: string;
  readonly sessionName?: string;
  readonly cwd?: string;
  readonly hits: readonly SessionSearchHitMsg[];
}

/**
 * Group by session, keeping the sorted order of first appearance.
 *
 * Keyed by machine *and* session: two machines can carry the same session id — a mirrored session,
 * or simply a vendor id that is only unique per host — and merging them into one card would claim
 * that two machines' history was one conversation.
 */
export function groupBySession(hits: readonly SessionSearchHitMsg[]): HitGroup[] {
  const groups = new Map<string, { group: HitGroup; hits: SessionSearchHitMsg[] }>();
  const order: string[] = [];
  for (const hit of hits) {
    const key = `${hit.machineId} ${hit.sessionId}`;
    let entry = groups.get(key);
    if (!entry) {
      const list: SessionSearchHitMsg[] = [];
      entry = {
        group: {
          key,
          sessionId: hit.sessionId,
          machineId: hit.machineId,
          vendor: hit.vendor,
          ...(hit.sessionName === undefined ? {} : { sessionName: hit.sessionName }),
          ...(hit.cwd === undefined ? {} : { cwd: hit.cwd }),
          hits: list,
        },
        hits: list,
      };
      groups.set(key, entry);
      order.push(key);
    }
    entry.hits.push(hit);
  }
  return order.map((key) => groups.get(key)!.group);
}

/** One clickable count in the facet rail. */
export interface Facet {
  readonly value: string;
  readonly label: string;
  readonly count: number;
}

export interface Facets {
  readonly machines: readonly Facet[];
  readonly sessions: readonly Facet[];
  readonly authors: readonly Facet[];
}

/**
 * Counts over the result set, for the narrow-by rail.
 *
 * Over the *results*, not over the corpus: these say "of what came back, this many are from here",
 * which is the honest claim a client can make. A count over everything the machines hold would need
 * a second query per facet, and a truncated scan could not answer it correctly anyway.
 */
export function computeFacets(
  hits: readonly SessionSearchHitMsg[],
  names: { machineName?: (id: string) => string | undefined } = {},
): Facets {
  const machines = new Map<string, number>();
  const sessions = new Map<string, { sessionId: string; label: string; count: number }>();
  const authors = new Map<string, number>();
  for (const hit of hits) {
    machines.set(hit.machineId, (machines.get(hit.machineId) ?? 0) + 1);
    authors.set(hit.author, (authors.get(hit.author) ?? 0) + 1);
    const key = `${hit.machineId} ${hit.sessionId}`;
    const existing = sessions.get(key);
    sessions.set(key, {
      sessionId: hit.sessionId,
      label: hit.sessionName ?? existing?.label ?? hit.sessionId,
      count: (existing?.count ?? 0) + 1,
    });
  }
  const byCount = (a: Facet, b: Facet) => b.count - a.count || a.label.localeCompare(b.label);
  return {
    machines: [...machines]
      .map(([value, count]) => ({ value, label: names.machineName?.(value) ?? value, count }))
      .sort(byCount),
    sessions: [...sessions.values()]
      .map((entry) => ({ value: entry.sessionId, label: entry.label, count: entry.count }))
      .sort(byCount),
    authors: [...authors].map(([value, count]) => ({ value, label: value, count })).sort(byCount),
  };
}

/** What the coverage banner needs to know, reduced from the per-machine rows. */
export interface CoverageSummary {
  readonly answered: number;
  readonly total: number;
  readonly failed: readonly string[];
  readonly truncated: readonly string[];
  readonly scannedSessions: number;
  /** Machines that have neither answered nor failed yet. Non-empty only mid-flight. */
  readonly pending: readonly string[];
  /**
   * True when what is on screen is not the whole answer: something failed, something truncated, or
   * something has not answered yet.
   *
   * The third case is the one worth spelling out. Coverage is summarized on every incremental
   * snapshot, so between the first machine's reply and the last one's there is a moment where hits
   * are on screen and a machine is still reading its disk. Counting only failures would render that
   * moment in the same neutral frame as a finished search - "3 results" over a complete-looking
   * banner, from half the fleet. Pending is a smaller lie than failed but it is the same lie.
   */
  readonly partial: boolean;
}

export function summarizeCoverage(coverage: readonly MachineCoverage[]): CoverageSummary {
  const failed = coverage
    .filter((entry) => entry.state === "failed")
    .map((entry) => entry.machineId);
  const truncated = coverage.filter((entry) => entry.truncated).map((entry) => entry.machineId);
  const pending = coverage
    .filter((entry) => entry.state === "pending")
    .map((entry) => entry.machineId);
  return {
    answered: coverage.filter((entry) => entry.state === "ok").length,
    total: coverage.length,
    failed,
    truncated,
    pending,
    scannedSessions: coverage.reduce((sum, entry) => sum + entry.scannedSessions, 0),
    partial: failed.length > 0 || truncated.length > 0 || pending.length > 0,
  };
}
