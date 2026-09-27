/**
 * What the permission bar shows, derived from a transcript in **one pass**.
 *
 * Split out of `SessionPanel` for two reasons. It was five separate scans of the whole event array
 * in the render body - a `filter` into a `Set`, a loop, a second `filter`, a reversed *copy*, and a
 * `find` - so it cost O(events) five times over on every render of the pane, and the pane re-renders
 * on every event of its own session and on every portal mutation anywhere in the window. And none of
 * it was memoizable in place: the values are read straight into JSX, so there was nothing to key a
 * `useMemo` on until the derivation had a name.
 *
 * Pure, so the rules a reader notices when they break - which request the bar offers, and whether a
 * withdrawal is allowed to read as somebody's decision - are testable without a pane.
 */

import type { SessionEventMsg } from "@cadre/protocol";

/** The decision a person made, as the bar names them. */
export interface PermissionResolution {
  name: string;
  decision: "allow" | "deny";
  /** The decider's identity is only what a local connection claimed (#893). Absent otherwise. */
  local?: true;
}

export interface PermissionBarState {
  /**
   * The request the bar is about, or `undefined` for a transcript with none.
   *
   * Always a `permission_request` when present - it is chosen from those alone - but returned as the
   * event rather than a flag because the caller renders from it.
   */
  pending: SessionEventMsg | undefined;
  requestId: string;
  /** Already defaulted, since three call sites rendered the same fallback. */
  tool: string;
  resolution: PermissionResolution | undefined;
  withdrawal: { reason: string } | undefined;
}

function requestIdOf(event: SessionEventMsg): string {
  return String((event.event.data as { requestId?: string }).requestId ?? "");
}

export function permissionBarState(events: readonly SessionEventMsg[]): PermissionBarState {
  const requests: SessionEventMsg[] = [];
  /** First wins, which is what `events.find` gave: a later duplicate decision does not replace it. */
  const resolvedById = new Map<string, SessionEventMsg>();
  /**
   * Kept apart from the resolutions all the way through, rather than merged into one "settled" map,
   * because the two mean opposite things to a reader: one names a person who decided, the other
   * exists precisely because nobody did. Merging them is how a withdrawal ends up rendered as
   * somebody's decision.
   *
   * First withdrawal wins: a session's own gate withdraws with the reason only it knows, and a later
   * sweep would otherwise overwrite it with the daemon's more generic one.
   */
  const withdrawnById = new Map<string, { reason: string }>();

  for (const event of events) {
    switch (event.event.kind) {
      case "permission_request":
        requests.push(event);
        break;
      case "approval_resolved": {
        const id = requestIdOf(event);
        if (!resolvedById.has(id)) resolvedById.set(id, event);
        break;
      }
      case "permission_withdrawn": {
        const id = requestIdOf(event);
        const data = event.event.data as { reason?: string };
        if (!withdrawnById.has(id)) {
          withdrawnById.set(id, { reason: String(data.reason ?? "no longer answerable") });
        }
        break;
      }
      default:
        break;
    }
  }

  /*
   * Prefer the latest request that is still a *question*; fall back to the most recent request so its
   * decided (or withdrawn) badge stays visible. Picking the first match would stick on an
   * already-decided prompt and hide a later one (deferred-followups, 3c). A withdrawn request counts
   * as settled for the same reason a decided one does: it is no longer the thing this bar should be
   * offering to answer.
   *
   * Scanned backwards in place rather than over a reversed copy - the copy was one of the five passes.
   */
  let pending: SessionEventMsg | undefined;
  for (let i = requests.length - 1; i >= 0; i -= 1) {
    const candidate = requests[i];
    if (candidate === undefined) continue;
    const id = requestIdOf(candidate);
    if (!resolvedById.has(id) && !withdrawnById.has(id)) {
      pending = candidate;
      break;
    }
  }
  pending ??= requests[requests.length - 1];

  const data = (pending?.event.data ?? {}) as { requestId?: string; tool?: string };
  const requestId = String(data.requestId ?? "");
  const resolved = resolvedById.get(requestId);
  const resolution = resolved
    ? (() => {
        const d = resolved.event.data as {
          name?: string;
          userId?: string;
          decision: "allow" | "deny";
          origin?: string;
        };
        return {
          name: String(d.name ?? d.userId ?? "?"),
          decision: d.decision,
          ...(d.origin === "local" ? { local: true as const } : {}),
        };
      })()
    : undefined;

  return {
    pending,
    requestId,
    tool: String(data.tool ?? "tool"),
    resolution,
    withdrawal: withdrawnById.get(requestId),
  };
}
