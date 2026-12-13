/**
 * An org call the relay refused, with the refusal still attached.
 *
 * Every one of these routes used to throw `new Error("<label> failed (<status>)")`, discarding the
 * body. Two things went with it:
 *
 * - **The relay's own sentence.** Its errors are `{"error": "..."}`, and that string is the only part
 *   of a refusal a reader can act on. The surfaces that report these -- machine settings' notice
 *   line, the add-project dialog's error line -- could only say `(409)`.
 * - **The fields a refusal carries on purpose.** `POST /checkouts` answers 409 with `projectId`,
 *   `projectName` and `checkoutId` *precisely* so the client can offer to move the folder without a
 *   second round trip (#379). Discarding the body made that design unreachable (#383).
 *
 * `body` is the parsed object and nothing is promised about its keys, because the relay omits the
 * holder fields when it cannot name the holder -- their absence is a disclosure decision, not a
 * malformed response. A caller reads them defensively or not at all.
 */
export class RelayOrgError extends Error {
  readonly status: number;
  /** The relay's `error` string, when it sent one. */
  readonly detail: string | undefined;
  /** Everything the body carried, for the callers that need more than the sentence. */
  readonly body: Record<string, unknown>;

  constructor(label: string, status: number, body: Record<string, unknown>) {
    const detail = typeof body.error === "string" ? body.error : undefined;
    // The label stays in the message even when there is a sentence: one notice line reports several
    // different calls, and "folder already checked out" alone does not say what was being attempted.
    super(detail === undefined ? `${label} failed (${status})` : `${label} failed (${status}): ${detail}`);
    this.name = "RelayOrgError";
    this.status = status;
    this.detail = detail;
    this.body = body;
  }
}
