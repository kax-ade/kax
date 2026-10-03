/**
 * Failure messages for the relay REST wrappers.
 *
 * Several of these throws land in front of a person verbatim — `RecoveryConfigPanel`
 * and `ForkSessionDialog` both render `err.message` into the panel. A bare status code
 * ("provisioning org recovery failed (403)") tells them nothing they can act on, so we
 * append the relay's own detail plus what to do about that status.
 */

import { t } from "../i18n/index.js";
import { noteServerResponse, requestIdFromBody, type ResponseLike } from "./request-id.js";

/** The subset of `Response` these helpers need; the test fakes only supply `json`. */
export interface RelayErrorResponse {
  status: number;
  /** Real `fetch` responses have them; the test fakes may not. See request-id.ts. */
  headers?: ResponseLike["headers"];
  text?: () => Promise<string>;
  json?: () => Promise<unknown>;
}

/**
 * Status -> **key**, not status -> sentence. The map is module scope, so holding the resolved
 * English here would freeze this file's half of the UI in whatever language was active when the
 * module first loaded; `adviceFor` translates on lookup instead, at the moment the failure happens.
 */
const ADVICE = {
  401: "connection.relayErrors.advice401",
  403: "connection.relayErrors.advice403",
  404: "connection.relayErrors.advice404",
  409: "connection.relayErrors.advice409",
  429: "connection.relayErrors.advice429",
} as const satisfies Record<number, string>;

function adviceFor(status: number): string {
  if (status >= 500) return t("connection.relayErrors.advice5xx");
  return status in ADVICE ? t(ADVICE[status as keyof typeof ADVICE]) : "";
}

function errorField(raw: unknown): string {
  const field = (raw as { error?: unknown } | null | undefined)?.error;
  return typeof field === "string" ? field : "";
}

/**
 * The relay's own explanation, if it sent one, and the request id it stamped on the body
 * (#749). Bodies are read at most once: `text()` when the response has it (real `fetch`),
 * otherwise `json()`.
 */
async function readDetail(res: RelayErrorResponse): Promise<{ detail: string; requestId: string }> {
  if (typeof res.text === "function") {
    // An empty body needs no special case: JSON.parse("") throws into the catch, which
    // returns "" anyway. A guard here would be a branch no test could ever kill.
    const raw = (await res.text().catch(() => "")).trim();
    try {
      const body: unknown = JSON.parse(raw);
      return { detail: (errorField(body) || raw).slice(0, 200), requestId: requestIdFromBody(body) };
    } catch {
      return { detail: raw.slice(0, 200), requestId: "" };
    }
  }
  if (typeof res.json === "function") {
    const body = await res.json().catch(() => undefined);
    return { detail: errorField(body).slice(0, 200), requestId: requestIdFromBody(body) };
  }
  return { detail: "", requestId: "" };
}

/**
 * A failure the relay answered, as opposed to one where nothing answered at all. Tagged so a screen
 * can tell the two apart: this one's message is already written for a person (see
 * {@link relayFailure}); a `TypeError("Failed to fetch")` is the browser's own English.
 */
export class RelayFailure extends Error {
  override readonly name = "RelayFailure";
}

/**
 * A request that got no answer at all: `fetch` itself rejected. Its message is the browser's own
 * ("Failed to fetch") and is kept as the `cause`, not shown.
 */
export class RelayUnreachable extends Error {
  override readonly name = "RelayUnreachable";
}

/**
 * `fetchImpl`, with a rejection tagged as {@link RelayUnreachable} **where it happens**.
 *
 * Tagged at the request rather than recognised afterwards by type, because the type is not the
 * fact: `fetch` rejects with a `TypeError`, and so does `body.error` on a JSON `null` -- a relay
 * that *did* answer, read by code that then failed. Classifying every `TypeError` caught around a
 * whole flow called that second one a network outage and threw away the diagnostic (#1104 review).
 * Passing the wrapped function on (to `relayAuthenticate`, say) tags that call's network failures
 * too.
 */
export function reachable(fetchImpl: typeof fetch): typeof fetch {
  return (async (...args: Parameters<typeof fetch>) => {
    try {
      return await fetchImpl(...args);
    } catch (err) {
      throw new RelayUnreachable(err instanceof Error ? err.message : String(err), { cause: err });
    }
  }) as typeof fetch;
}

/**
 * What a screen shows for an error a relay call threw (#1104).
 *
 * - A {@link RelayFailure} is shown as written: it already is, for a person.
 * - A {@link RelayUnreachable} is a sentence in the reader's language; the browser's English goes.
 * - Anything else -- a failed key derivation, a response the client could not read -- is framed in
 *   the reader's language with its own message kept as a diagnostic. Calling it "could not reach
 *   the relay" would send the reader to check a network that is fine.
 */
export function describeRelayError(err: unknown): string {
  if (err instanceof RelayFailure) return err.message;
  if (err instanceof RelayUnreachable) return t("connection.relayErrors.unreachable");
  return t("connection.relayErrors.unexpected", { detail: err instanceof Error ? err.message : String(err) });
}

/**
 * Builds `<what> failed (<status>): <relay detail>. <what the user can do>. Request id: <id>`.
 *
 * The request id is on the end so a tester's screenshot carries it (#749): it names the one
 * server log line that explains this failure. It is also recorded for the diagnostics bundle
 * (request-id.ts), whether or not the message is ever shown.
 *
 * # What is translated, and what is deliberately not (#1104)
 *
 * The frame, the advice and the request id are keys. `<relay detail>` is the relay's own words and
 * is passed through as such. `what` is the **caller's** choice: a call whose failure is read on a
 * translated screen passes `t(...)` -- the account deletion and the three root-wrap calls the
 * Security tier makes -- and every other caller passes an English phrase that is a **diagnostic**,
 * naming the code path for a support log rather than speaking to the reader. Moving one of those to
 * a key is the fix when its screen is translated; the rule is the screen, not the call.
 */
export async function relayFailure(what: string, res: RelayErrorResponse): Promise<Error> {
  const { detail, requestId: bodyId } = await readDetail(res);
  const requestId = noteServerResponse(res, bodyId);
  const suffix = [
    detail,
    adviceFor(res.status),
    requestId ? t("connection.relayErrors.requestId", { id: requestId }) : "",
  ]
    .filter((part) => part.length > 0)
    .join(". ");
  // `what` is the caller's own phrase ("provisioning org recovery"), passed through untouched;
  // only the frame around it belongs to this file.
  const head = t("connection.relayErrors.failureHead", { what, status: res.status });
  return new RelayFailure(suffix.length > 0 ? `${head}: ${suffix}` : head);
}
