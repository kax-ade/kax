import type { SessionSummary } from "@cadre/protocol";

/**
 * The status a session is shown with, in the list and in its panel alike. **A conversation a live process holds reads `running`** (#998 §4, owner
 * decision 2026-10-26): a mirrored Claude or Codex session is running for as long as something holds
 * it, and idle or ended only once nothing does. The daemon keeps `status` in step with that itself;
 * this covers a daemon from before the decision, which ended a quiet mirror after five minutes while
 * still reporting it `occupied`. `error` is left alone: it is a fact about how the session went.
 */
export function rowStatus(session: Pick<SessionSummary, "status" | "state">): SessionSummary["status"] {
  return session.state === "occupied" && session.status === "ended" ? "running" : session.status;
}
