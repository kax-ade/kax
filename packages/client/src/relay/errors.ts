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
 * Builds `<what> failed (<status>): <relay detail>. <what the user can do>. Request id: <id>`.
 *
 * The request id is on the end so a tester's screenshot carries it (#749): it names the one
 * server log line that explains this failure. It is also recorded for the diagnostics bundle
 * (request-id.ts), whether or not the message is ever shown.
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
  return new Error(suffix.length > 0 ? `${head}: ${suffix}` : head);
}
