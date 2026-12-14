import type { MessageKey } from "../i18n/messageKey.js";

/**
 * Which per-agent controls a subagent tab offers: only what the adapter's live report says is
 * possible now (`canStop`, `canBackground`, `canInput`), and never to an observer.
 *
 * `stop` and `background` apply only while the agent is actively running a turn. `input` follows
 * `canInput` directly because an open Codex child thread can still accept follow-up turns after
 * completing its previous turn (the adapter flips `canInput` to `false` when the child closes or
 * refuses direct input).
 */
export function subagentControls(
  run: { status: string; subagentId?: string; canStop?: boolean; canBackground?: boolean; canInput?: boolean } | undefined,
  observer: boolean,
): { stop: boolean; background: boolean; input: boolean } {
  if (run === undefined || observer) {
    return { stop: false, background: false, input: false };
  }
  const running = run.status === "running";
  return {
    stop: running && run.canStop === true && run.subagentId !== undefined,
    background: running && run.canBackground === true,
    input: run.canInput === true && run.subagentId !== undefined,
  };
}

/**
 * Why "Ask the parent to message this subagent" is off, or `undefined` when it is on (#999).
 *
 * The action only drafts into the parent's composer, so it is offered exactly when that composer
 * could send the draft to a parent that can still reach the child: the parent must be running (an
 * ended parent's subagents ended with it, and a mirror another program holds is read-only here),
 * and the reader must be able to write to it.
 */
export function askParentBlock(
  parentState: string | undefined,
  observer: boolean,
): MessageKey | undefined {
  if (observer) return "session.subagents.askParentObserver";
  if (parentState === "occupied") return "session.subagents.askParentOccupied";
  if (parentState !== "alive") return "session.subagents.askParentEnded";
  return undefined;
}

/**
 * The drafted message: addressed to the subagent by the name and id its parent knows it by, with
 * the vendor's own tool named so the parent model reaches for it - Claude's `SendMessage`, Codex's
 * `send_input`. Ends where the writer's words go. Untrusted model output is quoted, never
 * interpreted: it is only text in a field the writer reads before sending.
 */
export function askParentDraft(
  t: (key: "session.subagents.askParentDraft" | "session.subagents.askParentDraftNoTool", options: { name: string; id: string; tool?: string }) => string,
  { vendor, sessionId, title, run }: {
    vendor: string | undefined;
    /** The child's own session id, which is always known and always *this* child. */
    sessionId: string;
    /** The child session's title, for when the parent's transcript is not loaded. */
    title?: string;
    run: { name: string; description: string; agentId?: string; subagentId?: string } | undefined;
  },
): string {
  /*
    Always addressed to **this** child. With the parent's transcript not loaded there is no `run`,
    and the session id still names it: discovery files a Claude child under its transcript's stem,
    `agent-<agentId>` (`claude_tail`), and a Codex child under its thread id, which is what
    `send_input` takes. Guessing "the latest one" instead could address a sibling.
  */
  const name = run === undefined ? (title ?? sessionId) : `${run.name} – ${run.description}`;
  const id = run?.agentId ?? run?.subagentId ?? vendorChildId(vendor, sessionId);
  const tool = vendor === "codex" ? "send_input" : vendor === "claude" ? "SendMessage" : undefined;
  const line = tool === undefined
    ? t("session.subagents.askParentDraftNoTool", { name, id })
    : t("session.subagents.askParentDraft", { name, id, tool });
  return `${line}\n\n`;
}

/** The id the vendor knows a child by, read off its KAX session id. */
export function vendorChildId(vendor: string | undefined, sessionId: string): string {
  return vendor === "claude" && sessionId.startsWith("agent-") ? sessionId.slice("agent-".length) : sessionId;
}
