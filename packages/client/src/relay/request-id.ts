/**
 * The last request id the relay's servers handed this client (#749).
 *
 * Both Go services stamp every response with `X-Request-Id` and add `requestId` to every JSON error
 * body, and log the same id on the matching server line. A tester who quotes it lets an operator
 * find that line in under a minute -- which is the whole of #749's first acceptance box, and the
 * reason this module exists.
 *
 * **This is the hook #750's "Copy diagnostics" bundle reads.** Call `lastServerRequest()` (any
 * response) or `lastFailedServerRequest()` (the most recent >= 400) and put the id in the bundle.
 * The id is not a secret: it is a random correlation token that names one log line.
 *
 * # Why both the header and the body
 *
 * The desktop webview reads the relay cross-origin and neither Go service emits CORS headers, so a
 * custom response header may be invisible to script even though the response itself arrives. The
 * body field is readable wherever the body is, so it wins; the header is the fallback for a success
 * (which has no body field) where the header happens to be visible.
 */

export interface ServerRequestRecord {
  /** The server's id for the request, exactly as it will appear in the log's `request_id`. */
  readonly id: string;
  /** The HTTP status that request got. */
  readonly status: number;
  /** When this client saw the response, ISO-8601 -- what a tester's "at 14:02" is checked against. */
  readonly at: string;
}

/** What this module needs of a response: a status and, if it has any, headers. */
export interface ResponseLike {
  readonly status: number;
  readonly headers?: { get(name: string): string | null } | null;
}

let lastAny: ServerRequestRecord | null = null;
let lastFailed: ServerRequestRecord | null = null;

/** The most recent response from either service that carried an id, or null. */
export function lastServerRequest(): ServerRequestRecord | null {
  return lastAny;
}

/** The most recent failed (status >= 400) response that carried an id, or null. */
export function lastFailedServerRequest(): ServerRequestRecord | null {
  return lastFailed;
}

/**
 * The same allowlist the servers apply to an inbound id, so something that is not one of theirs --
 * a proxy's error page's field, a hostile body -- is never shown to a user as if it were.
 */
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

/** The `requestId` field of a parsed error body, or "". */
export function requestIdFromBody(body: unknown): string {
  const field = (body as { requestId?: unknown } | null | undefined)?.requestId;
  return typeof field === "string" && ID_PATTERN.test(field) ? field : "";
}

function headerId(res: ResponseLike): string {
  try {
    const raw = res.headers?.get("x-request-id") ?? "";
    return ID_PATTERN.test(raw) ? raw : "";
  } catch {
    return "";
  }
}

/**
 * Record a response. `bodyId` is the error body's `requestId` when the caller has already parsed
 * it; otherwise only the header is consulted. Returns the id recorded, or "" when there was none.
 */
export function noteServerResponse(res: ResponseLike, bodyId = ""): string {
  const id = bodyId || headerId(res);
  if (id === "") return "";
  const record: ServerRequestRecord = { id, status: res.status, at: new Date().toISOString() };
  lastAny = record;
  if (res.status >= 400) lastFailed = record;
  return id;
}

/** Test seam: forget everything recorded. */
export function resetServerRequestsForTest(): void {
  lastAny = null;
  lastFailed = null;
}
