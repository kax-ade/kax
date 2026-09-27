/**
 * What the question card shows, derived from a transcript in **one pass**.
 *
 * The sibling of `permissionBar.ts`, deliberately shaped like it and for the same measured reason:
 * the pane re-renders on every event of its own session *and* on every portal mutation anywhere in
 * the window, so a derivation scanning the event array more than once costs O(events) every time.
 *
 * Pure, so the three rules a reader notices when they break are testable without a pane: which
 * question the card offers, whether a withdrawal can be mistaken for somebody's answer, and whether
 * a second pending question hides the first.
 */

import type { SessionEventMsg } from "@cadre/protocol";

/** One option, as the card renders it. */
export interface QuestionOption {
  id: string;
  label: string;
  description?: string;
  preview?: string;
}

/** One question, as the card renders it. */
export interface AgentQuestionView {
  id: string;
  prompt: string;
  header?: string;
  /**
   * `select` and `multi_select` are what v1 renders. Anything else is a kind this build does not
   * know — the wire's `kind` is an open enum precisely so a newer agent's question still arrives —
   * and the card degrades it to notes-or-skip rather than dropping the event.
   */
  kind: string;
  options: QuestionOption[];
  allowOther: boolean;
}

/** Who answered, as the card names them. */
export interface QuestionResolution {
  name: string;
  /** The answerer's identity is only what a local connection claimed (#893). Absent otherwise. */
  local?: true;
  outcome: "answered" | "skipped";
  /** `questionId` → the labels that were chosen, for the read-only record. */
  chosen: Map<string, string[]>;
  notes?: string;
}

export interface AgentQuestionState {
  /** The `agent_question` event the card is about, or `undefined` for a transcript with none. */
  pending: SessionEventMsg | undefined;
  requestId: string;
  vendorTool: string;
  questions: AgentQuestionView[];
  allowNotes: boolean;
  resolution: QuestionResolution | undefined;
  withdrawal: { reason: string } | undefined;
  /**
   * Whether a question is **open** — nobody has answered it and nothing has retired it.
   *
   * The one field outside the card that matters: the composer reads it, so this is what decides
   * whether a person can type. Derived rather than latched, which is what keeps a *refused* answer
   * from wedging the pane — see `SessionPanel`.
   */
  blocking: boolean;
}

const EMPTY: AgentQuestionState = {
  pending: undefined,
  requestId: "",
  vendorTool: "",
  questions: [],
  allowNotes: false,
  resolution: undefined,
  withdrawal: undefined,
  blocking: false,
};

function requestIdOf(event: SessionEventMsg): string {
  return String((event.event.data as { requestId?: string }).requestId ?? "");
}

function viewOf(raw: unknown): AgentQuestionView | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const q = raw as Record<string, unknown>;
  const id = typeof q.id === "string" ? q.id : undefined;
  const prompt = typeof q.prompt === "string" ? q.prompt : undefined;
  if (id === undefined || prompt === undefined) return undefined;
  const options: QuestionOption[] = Array.isArray(q.options)
    ? q.options.flatMap((o) => {
        if (typeof o !== "object" || o === null) return [];
        const option = o as Record<string, unknown>;
        if (typeof option.id !== "string" || typeof option.label !== "string") return [];
        return [{
          id: option.id,
          label: option.label,
          ...(typeof option.description === "string" ? { description: option.description } : {}),
          ...(typeof option.preview === "string" ? { preview: option.preview } : {}),
        }];
      })
    : [];
  return {
    id,
    prompt,
    ...(typeof q.header === "string" ? { header: q.header } : {}),
    kind: typeof q.kind === "string" ? q.kind : "select",
    options,
    allowOther: q.allowOther === true,
  };
}

export function agentQuestionState(events: readonly SessionEventMsg[]): AgentQuestionState {
  const asked: SessionEventMsg[] = [];
  /** First wins, matching `permissionBar`: a later duplicate answer does not replace it. */
  const answeredById = new Map<string, SessionEventMsg>();
  /**
   * Kept apart from the answers all the way through, rather than merged into one "settled" map,
   * because the two mean opposite things to a reader: one names a person who answered, the other
   * exists precisely because nobody did. Merging them is how a withdrawal ends up rendered as
   * somebody's answer — the defect `permission_withdrawn` was added to close, in a new place.
   */
  const withdrawnById = new Map<string, { reason: string }>();

  for (const event of events) {
    switch (event.event.kind) {
      case "agent_question":
        asked.push(event);
        break;
      case "question_answered": {
        const id = requestIdOf(event);
        if (!answeredById.has(id)) answeredById.set(id, event);
        break;
      }
      case "permission_withdrawn": {
        const id = requestIdOf(event);
        const data = event.event.data as { reason?: string };
        if (!withdrawnById.has(id)) {
          withdrawnById.set(id, { reason: String(data.reason ?? "no longer answerable") });
        }
        break;
      }
      default:
        break;
    }
  }
  if (asked.length === 0) return EMPTY;

  /*
    Several pending questions form a **stack**: the card shows the newest unanswered, so answering
    it makes the next-newest the newest unanswered and the card re-renders as that one. Nothing is
    unreachable and the composer stays disabled until the stack is empty. Scanned backwards in place
    rather than over a reversed copy, which would be a second pass.

    Falling back to the most recent question keeps its answered badge on screen once the stack is
    empty, which is `permissionBar`'s rule and the reason a decided prompt does not simply vanish.
  */
  let pending: SessionEventMsg | undefined;
  for (let i = asked.length - 1; i >= 0; i -= 1) {
    const candidate = asked[i];
    if (candidate === undefined) continue;
    const id = requestIdOf(candidate);
    if (!answeredById.has(id) && !withdrawnById.has(id)) {
      pending = candidate;
      break;
    }
  }
  const blocking = pending !== undefined;
  pending ??= asked[asked.length - 1];

  const data = (pending?.event.data ?? {}) as {
    requestId?: string;
    vendorTool?: string;
    questions?: unknown;
    allowNotes?: unknown;
  };
  const requestId = String(data.requestId ?? "");
  const questions = Array.isArray(data.questions)
    ? data.questions.flatMap((q) => {
        const view = viewOf(q);
        return view === undefined ? [] : [view];
      })
    : [];

  const answered = answeredById.get(requestId);
  const resolution = answered
    ? (() => {
        const d = answered.event.data as {
          name?: string;
          userId?: string;
          outcome?: string;
          notes?: string;
          answers?: unknown;
          origin?: string;
        };
        // Labels rather than the ids on the wire: the record a person reads has to say "OAuth", and
        // the ids are CADRE's synthetic handles. Resolved against the question that was asked,
        // which is why this needs `pending` and not just the answer event.
        const chosen = new Map<string, string[]>();
        if (Array.isArray(d.answers)) {
          for (const raw of d.answers) {
            if (typeof raw !== "object" || raw === null) continue;
            const item = raw as { questionId?: unknown; optionIds?: unknown; other?: unknown };
            if (typeof item.questionId !== "string") continue;
            const question = questions.find((q) => q.id === item.questionId);
            const labels = Array.isArray(item.optionIds)
              ? item.optionIds.flatMap((id) => {
                  const option = question?.options.find((o) => o.id === id);
                  return option === undefined ? [] : [option.label];
                })
              : [];
            if (typeof item.other === "string" && item.other !== "") labels.push(item.other);
            chosen.set(item.questionId, labels);
          }
        }
        return {
          name: String(d.name ?? d.userId ?? "?"),
          ...(d.origin === "local" ? { local: true as const } : {}),
          outcome: d.outcome === "skipped" ? ("skipped" as const) : ("answered" as const),
          chosen,
          ...(typeof d.notes === "string" && d.notes !== "" ? { notes: d.notes } : {}),
        };
      })()
    : undefined;

  return {
    pending,
    requestId,
    vendorTool: String(data.vendorTool ?? "agent"),
    questions,
    allowNotes: data.allowNotes === true,
    resolution,
    withdrawal: withdrawnById.get(requestId),
    blocking,
  };
}
