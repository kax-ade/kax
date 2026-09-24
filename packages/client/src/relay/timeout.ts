/**
 * A deadline for relay HTTP requests, because `fetch` does not have one.
 *
 * # Why this exists
 *
 * Nothing in the client bounded a relay request. That was invisible for as long as a broken relay
 * *refused* the connection - `fetch` rejects on ECONNREFUSED in milliseconds, and every caller
 * already reports that. It stopped being invisible against a relay that **accepts the socket and
 * never answers**: a half-started stack, where the port is bound by a supervisor or a container
 * proxy while the process behind it is not serving. There `fetch` waits for as long as the tab
 * lives.
 *
 * The two symptoms that produces are both worse than an error:
 *
 * - **Sign-in appears to do nothing.** `probeRelay` has a perfectly good `unreachable` result and
 *   simply never reaches it, so the button spins with no end state.
 * - **The org tree never arrives and never retries.** `refreshOrgTree` retries in its `catch`, and
 *   a promise that never settles never enters it - so the sidebar sits empty on a connection the
 *   UI still draws as green, which is exactly the screen the retry was added to prevent.
 *
 * # Headers, not the whole response
 *
 * The deadline covers the wait for a *response*, and is cancelled the moment one starts arriving.
 * A whole-request deadline was the first shape of this and is wrong here: `GET /archives/{id}/contents`
 * streams an archive that can take far longer than any sensible timeout to read, and aborting it at
 * fifteen seconds would break a working download to protect against a stalled one. What this
 * detects is silence, and silence ends when the headers land.
 */

import { noteServerResponse } from "./request-id.js";

/**
 * How long to wait for a relay to begin answering.
 *
 * Generous on purpose. This is not a latency budget - it is the line between "slow" and "never",
 * and everything it fires on is already broken. A tighter bound would start failing cold starts and
 * slow links, which are the cases where a user least wants to be told to try again.
 */
export const RELAY_REQUEST_TIMEOUT_MS = 15_000;

/** Thrown in place of the abort, so the message a caller reports says what actually happened. */
export class RelayTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`no answer from the relay after ${Math.round(timeoutMs / 1000)}s`);
    this.name = "RelayTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Wrap a `fetch` so a request that is never answered fails instead of hanging.
 *
 * Applied at the two places the client turns "some fetch" into "the fetch this session uses" -
 * `createController` and `probeRelay` - rather than at each of the thirty-odd call sites, so a
 * relay helper added later is covered without having to remember this file.
 *
 * `AbortSignal.timeout` would be the obvious spelling and is not used: it cannot be cancelled, so
 * it would still be live during the body read and would abort a long download. A controller this
 * function owns can be, and is, in the `finally`.
 */
export function withRequestTimeout(
  fetchImpl: typeof fetch,
  timeoutMs: number = RELAY_REQUEST_TIMEOUT_MS,
): typeof fetch {
  return async (input, init) => {
    const controller = new AbortController();

    /*
      Every signal the caller could have handed in, not just the obvious one.

      `fetch` accepts a signal in two places - on the `init` and on a `Request` passed as `input` -
      and passing our own on the init silently displaces **both**, because init's signal wins by
      spec wherever the two disagree. So a caller's cancellation has to be forwarded rather than
      merely deferred to, and a `Request`-carried signal is as real as an init-carried one even
      though nothing in `relay/` currently uses either.

      `AbortSignal.any` would say all of this in one line and is unavailable: it lands in Safari
      17.4, against the 16 baseline in `platform/supported.ts`.
    */
    const carried = typeof Request !== "undefined" && input instanceof Request ? input.signal : undefined;
    const callerSignals = [init?.signal ?? undefined, carried].filter(
      (signal): signal is AbortSignal => signal !== undefined && signal !== null,
    );

    /*
      Which of the two reached the controller first, in one variable rather than a flag each.

      Only one of them is a timeout, and the pair can arrive in either order: the caller can give up
      before the deadline, and the deadline can fire before a caller who then gives up on the abort
      already in flight. Two booleans read after the fact cannot express "first" - whichever is
      consulted first in the `catch` silently wins - so the decision is made once, at the point of
      abort, by whoever gets there.
    */
    let cause: "caller" | "deadline" | undefined;

    const cancel = (signal: AbortSignal) => {
      if (cause !== undefined) return;
      cause = "caller";
      controller.abort(signal.reason);
    };
    for (const signal of callerSignals) {
      if (signal.aborted) {
        cancel(signal);
        continue;
      }
      /*
        `once` rather than a paired `removeEventListener`, because there is no moment at which
        removing it would be right. The obvious one - alongside `clearTimeout` when the headers
        land - is what a review caught: the body is still bound to this controller, so dropping
        the listener there leaves a caller unable to cancel a download it has only just started
        receiving. Nothing here knows when a body read ends, so the listener lives as long as the
        caller's own signal does, which is what `AbortSignal.any` would also do.
      */
      signal.addEventListener("abort", () => cancel(signal), { once: true });
    }

    const timer = setTimeout(() => {
      // A request the caller already gave up on is not a relay that went quiet.
      if (cause !== undefined) return;
      cause = "deadline";
      controller.abort();
    }, timeoutMs);

    try {
      const response = await fetchImpl(input, { ...init, signal: controller.signal });
      // Every response through the session's fetch leaves its server request id behind for the
      // diagnostics bundle (#749). Header only: the body belongs to the caller, and reading it here
      // would consume it. Error bodies add theirs through relayFailure.
      noteServerResponse(response);
      return response;
    } catch (error) {
      /*
        Only the deadline becomes a timeout, and only when it is what actually aborted the request.

        A rejection can arrive long after the abort that caused it - trivially so with an injected
        `fetchImpl`, which this signature exists to support - so "has the deadline passed by now"
        is the wrong question. `cause` answers "what stopped this", which is the one the message is
        about: reporting a request the app itself cancelled as "no answer from the relay" would put
        an outage on screen every time a user navigated away mid-request.
      */
      if (cause === "deadline") throw new RelayTimeoutError(timeoutMs);
      throw error;
    } finally {
      // The *timer* is what the headers disarm. The listeners deliberately outlive them.
      clearTimeout(timer);
    }
  };
}
