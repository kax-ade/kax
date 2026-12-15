import type { SessionEventMsg } from "@kax/protocol";

interface Pending { kind: "approval" | "question" | "plan"; requestId: string; body: string; event: SessionEventMsg }
/** Request ids, rather than event positions, make replay and overlapping requests idempotent. */
export function requestsOf(events: readonly SessionEventMsg[], t: (key: "notifications.aTool" | "notifications.questionBody") => string): Pending[] {
  const pending = new Map<string, Pending>();
  const settled = new Set<string>();
  let plan: Pending | undefined;
  for (const event of events) {
    const data = (event.event.data ?? {}) as Record<string, unknown>;
    const requestId = typeof data.requestId === "string" ? data.requestId : "";
    const kind = event.event.kind;
    if (kind === "approval_resolved" || kind === "permission_withdrawn") settled.add(`approval:${requestId}`);
    if (kind === "question_answered" || kind === "permission_withdrawn") settled.add(`question:${requestId}`);
    if (kind === "permission_request" && requestId) pending.set(`approval:${requestId}`, { kind: "approval", requestId, body: typeof data.tool === "string" ? data.tool : t("notifications.aTool"), event });
    if (kind === "agent_question" && requestId) {
      const first = Array.isArray(data.questions) ? data.questions[0] as { prompt?: unknown } | undefined : undefined;
      pending.set(`question:${requestId}`, { kind: "question", requestId, body: typeof first?.prompt === "string" ? first.prompt : t("notifications.questionBody"), event });
    }
    if (typeof data.subagentId === "string") continue;
    if (kind === "user_message" || kind === "binding_changed") plan = undefined;
    if (kind === "plan" && Array.isArray(data.entries)) {
      const unfinished = data.entries.filter((entry: unknown) => entry && typeof entry === "object" && (entry as { status?: unknown }).status !== "completed") as { content?: unknown }[];
      plan = unfinished.length ? { kind: "plan", requestId: String(event.seq), body: unfinished.map((entry) => typeof entry.content === "string" ? entry.content : "").filter(Boolean).join(" · "), event } : undefined;
    }
  }
  return [...pending.values()].filter((item) => !settled.has(`${item.kind}:${item.requestId}`)).concat(plan ? [plan] : []);
}
