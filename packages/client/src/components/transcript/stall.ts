/**
 * A turn that has stopped moving (#1396): how long counts as stuck, and what "Interrupt and
 * continue" sends.
 *
 * The case that asked for this was a Claude chat that sat on `Working…` for forty minutes after a
 * Bash call. The command had finished; the CLI never took the next step. Nothing CADRE could see
 * distinguished that from a long build, except time - so the threshold is a person's setting, and
 * the remedy is one click instead of "press Esc, then think of what to type".
 */
import type { StoreApi } from "zustand";
import type { Controller } from "../../store/controller.js";
import type { SessionState } from "../../store/store.js";

/** The choices Settings offers, in minutes. `0` is off. */
export const STALL_MINUTES_OPTIONS = [0, 2, 5, 10, 15, 30, 60] as const;

/** Ten minutes: longer than an ordinary test run or build, far shorter than the forty in #1396. */
export const DEFAULT_STALL_MINUTES = 10;

/** Validated rather than trusted: the settings document is a file a person can edit. */
export function isStallMinutes(value: unknown): value is number {
  return typeof value === "number" && (STALL_MINUTES_OPTIONS as readonly number[]).includes(value);
}

/** Whole minutes of `ms`, never below one - the notice only speaks once a minute has passed. */
export function stalledMinutes(ms: number): number {
  return Math.max(1, Math.floor(ms / 60_000));
}

/** How long to wait for the daemon to say what it did with the continue prompt before giving up. */
export const CONTINUE_WAIT_MS = 30_000;

/**
 * Stop the turn, and let the conversation go on.
 *
 * **A continue prompt, delivered through the queue's own "send now".** `session.queue.flush` is
 * the daemon's interrupt-then-deliver, in that order, under its own lock: it stops the running turn
 * (which settles as `cancelled`, not failed - #1372) and hands the queue to the agent as the next
 * turn. Queueing the prompt and then flushing it is therefore the existing "Send now" gesture, with
 * words the person did not have to type.
 *
 * **The flush waits for the daemon to report the prompt queued**, and is skipped when it reports it
 * delivered instead. Sending both at once was the first shape, and an independent review found the
 * hole in it: a turn that ends on its own between the two commands takes the prompt straight
 * through as a new turn, and the flush that follows interrupts *that* - the continuation stopped by
 * its own button. So this watches the store: a new queue entry carrying the prompt means the turn
 * is still running and the flush is wanted; a `user_message` carrying it means it went straight
 * through and the flush would only do harm. Matched by text, because the entry's `userId` is the
 * daemon's stamp of the connection rather than anything this client chose.
 *
 * **One window is left, and it is a round trip wide.** A turn that ends on its own *after* the queue
 * reported the prompt and *before* the flush arrives has its queue drained into a new turn, and the
 * flush - which interrupts whatever is running, queue or not - stops that one. Closing it needs a
 * flush that is conditional on the queue, which the daemon's `session.queue.flush` deliberately is
 * not: other callers send it straight after an input and rely on it interrupting even when it
 * overtakes that input on the local socket. Against a turn that has already made no progress for
 * the whole threshold, finishing inside one round trip is not a case worth a protocol change; if it
 * happens, the person sees a cancelled turn under their prompt and presses send again.
 *
 * Why continue rather than only stop: the button promises the conversation carries on, and in the
 * reported case the agent's step had in fact finished - what it needed was a nudge, and the prompt
 * says to check before repeating the step. A bare stop would leave the person to write that.
 *
 * **A terminal-backed session only stops.** There the vendor's own TUI owns its input queue, so text
 * sent while it is busy would be typed into the CLI rather than queued here, and nothing could
 * order it after the interrupt. The person types the next message themselves.
 *
 * Returns a function that stops watching; the watch also ends on its own after
 * {@link CONTINUE_WAIT_MS}, so a reply that never comes leaves nothing behind.
 */
export function interruptAndContinue(
  controller: Pick<Controller, "interrupt" | "sendInput" | "flushQueued">,
  store: StoreApi<SessionState>,
  sessionId: string,
  options: { pty: boolean; prompt: string; setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (handle: unknown) => void },
): () => void {
  if (options.pty) {
    controller.interrupt(sessionId);
    return () => {};
  }
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const before = store.getState();
  const queuedBefore = new Set((before.queues.get(sessionId) ?? []).map((entry) => entry.id));
  const seenBefore = (before.transcripts.get(sessionId) ?? []).length;
  let done = false;
  let unsubscribe = () => {};
  let timer: unknown;
  const stop = () => {
    if (done) return;
    done = true;
    unsubscribe();
    clearTimer(timer);
  };
  const check = (state: SessionState) => {
    if (done) return;
    if ((state.queues.get(sessionId) ?? []).some((entry) => !queuedBefore.has(entry.id) && entry.text === options.prompt)) {
      stop();
      controller.flushQueued(sessionId);
      return;
    }
    const events = state.transcripts.get(sessionId) ?? [];
    for (let i = Math.max(0, Math.min(seenBefore, events.length) - 1); i < events.length; i += 1) {
      const event = events[i]!;
      const data = event.event.data as { text?: unknown } | null | undefined;
      if (event.event.kind === "user_message" && data?.text === options.prompt) {
        stop();
        return;
      }
    }
  };
  unsubscribe = store.subscribe(check);
  timer = setTimer(stop, CONTINUE_WAIT_MS);
  controller.sendInput(sessionId, options.prompt);
  // A store that answered inside the send (a direct daemon connection is synchronous) has already
  // changed by now, and a subscription only hears what changes after it.
  check(store.getState());
  return stop;
}
