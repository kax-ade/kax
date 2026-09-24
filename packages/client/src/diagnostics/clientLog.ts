/**
 * The transport's own telemetry, kept where a person can see it (#750).
 *
 * `RelayTransportClient` and the socket under it report through a `log` line sink that defaults to
 * `console.error` — "a place nobody can look" in a packaged Tauri build, as that option's own
 * comment says. This is the app's end of it: every line is kept in a small ring buffer (the
 * diagnostics bundle reads it), and the handful of lines that describe something the *user* is
 * owed an explanation for also become a workbench problem.
 *
 * # Not every line, deliberately
 *
 * Most of what the transport logs is routine: a socket reconnecting, a data path re-establishing,
 * a frame dropped by an ordinary race. Turning those into cards would be worse than the silence
 * they replace — the same argument `problems.ts` makes about toasts — so only the kinds that leave
 * the session visibly wrong are surfaced, and each is keyed so a repeat replaces its own card
 * rather than stacking. The rest stay in the buffer, which is what a bug report carries.
 *
 * # Nothing secret ever reaches either
 *
 * Every line here is composed by the transport from machine ids, scopes, byte counts and reasons;
 * no key, token or frame body is in any of them. The buffer is capped and holds only the last
 * {@link CLIENT_LOG_TAIL} lines.
 */

import { reportWorkbenchProblem } from "../workbench/problems.js";

/** How much of the transport's log the diagnostics bundle can carry. */
export const CLIENT_LOG_TAIL = 200;

let lines: readonly string[] = [];
const listeners = new Set<() => void>();

/** The last {@link CLIENT_LOG_TAIL} transport lines, oldest first. */
export function clientTransportLog(): readonly string[] {
  return lines;
}

export function subscribeToClientTransportLog(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Test seam: forget everything, as a fresh page would. */
export function resetClientTransportLog(): void {
  lines = [];
  for (const listener of [...listeners]) listener();
}

/**
 * The lines a user has to be told about, matched on the transport's own prefixes.
 *
 * Each entry's `what` is the whole identity of its card (see `reportWorkbenchProblem`), so two
 * oversized-frame refusals collapse into one card and a chunk drop does not erase a frame refusal.
 */
function problemFor(line: string): string | undefined {
  // Anchored on the relay client's own prefix *and* a fixed phrase at the start of its message, so a
  // quoted exception text inside some other line (a handler that threw, a key-access reason) cannot
  // land in the wrong card.
  if (!line.startsWith("[cadre:relay] ")) return undefined;
  const message = line.slice("[cadre:relay] ".length);
  if (message.startsWith("refused to send a ")) {
    return "A message was too large to send through the relay";
  }
  if (message.startsWith("refused a ") && message.includes(" key grant for machine=")) {
    return "A shared key was refused: it is sealed by a key this app does not recognise";
  }
  // `chunk dropped` is deliberately not here: its reasons are TTL expiry of an abandoned group,
  // eviction past the in-flight budget, and duplicates -- the reassembler's ordinary races and
  // memory bounds, which the transport's own comments say are not a session left wrong.
  return undefined;
}

/**
 * Record one transport line. `line` is exactly what the transport handed to its `log` sink.
 *
 * Returns the report's id when the line produced a card, so a test can assert on it.
 */
export function noteTransportLine(line: string): string | undefined {
  lines = [...lines, line].slice(-CLIENT_LOG_TAIL);
  for (const listener of [...listeners]) listener();
  const what = problemFor(line);
  if (what === undefined) {
    // Where it went before this sink existed, so a developer with a console sees what they always saw.
    console.error(line);
    return undefined;
  }
  // The failure *is* the line: the transport already spelled out the machine, the scope and the
  // reason, and the rendered card has no room for all of it. `reportWorkbenchProblem` logs it too,
  // which keeps one console line per occurrence for anyone with a console attached.
  return reportWorkbenchProblem(what, line);
}
