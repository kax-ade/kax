import type { SessionSummary } from "@cadre/protocol";

/** Recognize control envelopes even when an old daemon truncated their derived title. */
export function isCodexInternalContext(text: string): boolean {
  return /^\s*<codex_internal_context(?:\s|>)/.test(text);
}

/** A distinct name may be an explicit rename, including one that quotes the marker. */
export function hasCodexControlName(session: Pick<SessionSummary, "vendor" | "name" | "title">): boolean {
  return session.vendor === "codex"
    && session.title !== undefined
    && session.name.trim() === session.title.trim()
    && isCodexInternalContext(session.name);
}

/** Matches the daemon's title-only extraction; the transcript payload remains unchanged. */
export function codexTitleText(raw: string): string | undefined {
  let rest = raw;
  let objective: string | undefined;
  while (isCodexInternalContext(rest)) {
    const opening = /^\s*<codex_internal_context(?:\s[^>]*)?>/.exec(rest);
    if (opening === null) return undefined;
    const body = rest.slice(opening[0].length);
    let closing = body.indexOf("</codex_internal_context>");
    if (closing < 0) return undefined;
    const objectiveStart = body.indexOf("<objective>");
    if (objectiveStart >= 0 && objectiveStart < closing) {
      const contentStart = objectiveStart + "<objective>".length;
      const firstObjectiveEnd = body.indexOf("</objective>", contentStart);
      if (firstObjectiveEnd < 0) return undefined;
      // The objective is user data and can quote the envelope's closing marker.
      closing = body.indexOf("</codex_internal_context>", firstObjectiveEnd + "</objective>".length);
      if (closing < 0) return undefined;
      const objectiveEnd = body.lastIndexOf("</objective>", closing);
      objective ??= body.slice(contentStart, objectiveEnd).trim() || undefined;
    }
    rest = body.slice(closing + "</codex_internal_context>".length);
  }
  return rest.trim() === "" ? objective : rest;
}
