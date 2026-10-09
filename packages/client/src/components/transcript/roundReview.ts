import type { SessionEventMsg, SessionRoundSummaryMsg } from "@cadre/protocol";
import { isEditToolName } from "../../diff/fileEdits.js";

/** Retain loaded edits and pairing records after the transcript releases detail pages. */
export function mergeRoundReviewEvents(previous: readonly SessionEventMsg[], incoming: readonly SessionEventMsg[], rounds: readonly SessionRoundSummaryMsg[], sessionId: string): readonly SessionEventMsg[] {
  const prompts = new Set(rounds.flatMap((round) => round.prompt === undefined ? [] : [round.prompt.seq]));
  const revisions = new Map(rounds.flatMap((round) => round.prompt === undefined ? [] : [[round.prompt.seq, round.revision] as const]));
  let keep = rounds.length === 0 || rounds[0]?.prompt === undefined;
  const events = new Map(previous.filter((event) => {
    if (event.event.kind === "user_message") keep = rounds.length === 0 || (prompts.has(event.seq) &&
      (revisions.get(event.seq) === undefined || revisions.get(event.seq) === (event.event.data as { roundRevision?: unknown } | undefined)?.roundRevision));
    return keep;
  }).map((event) => [event.seq, event]));
  for (const round of rounds) {
    if (round.prompt === undefined) continue;
    const prompt = { type: "session.event" as const, sessionId, ...round.prompt,
      event: { ...round.prompt.event, data: { ...round.prompt.event.data as Record<string, unknown>, roundRevision: round.revision } } };
    if (!events.has(prompt.seq)) events.set(prompt.seq, prompt);
  }
  for (const event of incoming) {
    if (!["user_message", "tool_call", "tool_result"].includes(event.event.kind)) continue;
    const held = events.get(event.seq);
    if (event.event.kind === "user_message" && String((held?.event.data as { text?: unknown } | undefined)?.text ?? "").length >
      String((event.event.data as { text?: unknown } | undefined)?.text ?? "").length) continue;
    events.set(event.seq, event.event.kind === "user_message" ? { ...event, event: { ...event.event,
      data: { ...event.event.data as Record<string, unknown>, roundRevision: revisions.get(event.seq) } } } : event);
  }
  const editIds = new Set([...events.values()].filter((event) => event.event.kind === "tool_call" &&
    isEditToolName(String((event.event.data as { name?: unknown } | undefined)?.name))).map((event) =>
    String((event.event.data as { toolCallId?: unknown; id?: unknown }).toolCallId ?? (event.event.data as { id?: unknown }).id)));
  const retained = [...events.values()].sort((a, b) => a.seq - b.seq).map((event) => {
    if (event.event.kind === "user_message") return event;
    const data = event.event.data as Record<string, unknown> | undefined;
    if (editIds.has(String(data?.toolCallId ?? data?.id))) return event;
    if (data === undefined || Object.keys(data).every((key) => ["toolCallId", "id", "name", "isError", "subagentId"].includes(key))) return event;
    return { ...event, event: { ...event.event, data: Object.fromEntries(Object.entries(data).filter(([key]) =>
      ["toolCallId", "id", "name", "isError", "subagentId"].includes(key))) } };
  });
  return retained.length === previous.length && retained.every((event, index) => event === previous[index]) ? previous : retained;
}

/** Indexed seqs are byte offsets; live seqs are a different namespace. Match replay by content. */
export function joinRoundReviewEvents(history: readonly SessionEventMsg[], live: readonly SessionEventMsg[]): readonly SessionEventMsg[] {
  const merged: SessionEventMsg[] = [];
  const calls = new Map<string, boolean[]>();
  let cursor = 0;
  let anchored = false;
  for (const event of live) {
    const data = event.event.data as Record<string, unknown> | undefined;
    const wire = String(data?.toolCallId ?? data?.id ?? "");
    const unmatchedCall = event.event.kind === "tool_result" && calls.get(wire)?.shift() === true;
    const position = unmatchedCall ? -1 : history.findIndex((older, index) => {
      if (index < cursor || event.ts !== older.ts || event.event.kind !== older.event.kind) return false;
      const previous = older.event.data as Record<string, unknown> | undefined;
      if (typeof data?.text === "string" && typeof previous?.text === "string") return data.text.startsWith(previous.text);
      if (wire === "" || wire !== String(previous?.toolCallId ?? previous?.id ?? "")) return false;
      if (event.event.kind === "tool_call") return data?.name === previous?.name &&
        (previous?.input === undefined || JSON.stringify(data?.input) === JSON.stringify(previous.input));
      return Object.entries(previous ?? {}).every(([key, value]) => JSON.stringify(data?.[key]) === JSON.stringify(value));
    });
    if (event.event.kind === "tool_call") {
      const queue = calls.get(wire) ?? [];
      queue.push(position < 0);
      calls.set(wire, queue);
    }
    if (position >= 0) {
      merged.push(...history.slice(cursor, position + 1));
      cursor = position + 1;
      anchored = true;
    } else {
      while (cursor < history.length && (history[cursor]!.ts < event.ts || (!anchored && history[cursor]!.ts === event.ts))) merged.push(history[cursor++]!);
      merged.push(event);
      anchored = true;
    }
  }
  merged.push(...history.slice(cursor));
  return merged;
}
