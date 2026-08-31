import type { SessionSummary } from "@cadre/protocol";

/**
 * Is this pane waiting for a transcript it has every reason to expect?
 *
 * Policy rather than three lines of React, for the reason `session-done.ts` and `turn.ts` are: the
 * *rule* is what was wrong, and a rule that lives in a component can only be tested through one.
 *
 * # The blank pane, and why the first attempt at this missed it
 *
 * This started as `lastSeq >= 0 && events.length === 0` — "the daemon says it has emitted something
 * and none of it is here". That is true of a conversation the daemon has already *materialised*, and
 * false of exactly the conversations that take longest to open.
 *
 * A discovered conversation is registered with **no tailer** (design D1: deriving a transcript costs
 * a read the roster deliberately does not pay), so it sits at `lastSeq: -1` until the first
 * `session.attach` materialises it. Measured against this machine's daemon: `target lastSeq=-1`,
 * then 297 events three milliseconds after attaching. So for every mirror opened for the first time
 * the old rule answered "not pending" and the pane drew **nothing at all** — no rows, no message.
 * That is the "white screen, no loading progress" that survived the first fix, and it is worst
 * exactly where the reader notices: switching quickly between conversations, where each one opened
 * is one the daemon has not materialised yet.
 *
 * # Why `state` and not a flag
 *
 * There is no "this is a mirror" field to ask — `SessionClass` was retired precisely because it
 * recorded who *started* a conversation when every caller wanted to know who controls it now. What
 * replaced it answers this well enough: a conversation nothing of CADRE's is executing is `dead` or
 * `occupied`, and one of those with no events is one whose transcript is on disk and not here yet.
 * A conversation CADRE just spawned is `alive` and genuinely has nothing to show, so it is not
 * waiting for anything and must not claim to be.
 *
 * **The residual, stated rather than hidden:** a conversation CADRE spawned, that was never typed
 * into, and that has since died reads `dead` with no events — and this calls it pending, so it
 * carries a loading line that will never resolve. It is a real hole and a narrow one (a session
 * spawned, abandoned before the first word, then reopened), and the alternative — treating "no
 * events" as "nothing to wait for" — is the defect this exists to fix, on every mirror on the
 * machine. Fixing it properly needs the daemon to say "this conversation has a transcript", which
 * `lastSeq` does not mean.
 */
export function transcriptIsPending(
  summary: Pick<SessionSummary, "lastSeq" | "state"> | undefined,
  eventCount: number,
): boolean {
  if (summary === undefined) return false;
  if (eventCount > 0) return false;
  // The daemon has emitted events for it, and none has reached this pane yet.
  if ((summary.lastSeq ?? -1) >= 0) return true;
  // Or nothing of CADRE's is executing it, which means its transcript is a file that exists and
  // this pane has not been given it yet. `alive` is the one state that means "there is genuinely
  // nothing here", because CADRE started it and would have the events if there were any.
  return summary.state === "dead" || summary.state === "occupied";
}
