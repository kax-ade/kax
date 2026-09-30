import { describe, expect, it } from "vitest";
import { normalizeClaudeTranscript, normalizeCodexRollout } from "@cadre/adapter/normalize";
import { toSessionEventMsgs } from "../ArchivedSessionView.js";
import { DATA_PART, eventsToMessages, type ConverterMessage } from "./convert.js";

/**
 * Issue #455, over the whole archive read path rather than any one link in it: vendor JSONL →
 * normalizer → `toSessionEventMsgs` → the converter that decides where a separator goes.
 *
 * The three suites either side of this one each check one link and all three passed while the
 * feature did not work: every event of an archived session was stamped `new Date(0)`, so the times
 * were false and #447's separators had no day change and no hour-long gap to find anywhere in the
 * file. Nothing that looked at a single link could see that, which is what this file is for.
 *
 * A small file on purpose — CI shards by file.
 */

const SESSION = "s-1";

function dividers(messages: ConverterMessage[]): { at: string; dayChanged: boolean }[] {
  return messages
    .map((m) => (Array.isArray((m as Record<string, any>).content) ? (m as any).content[0] : undefined))
    .filter((p) => p?.type === DATA_PART.timeDivider)
    .map((p) => p.data as { at: string; dayChanged: boolean });
}

function render(events: ReturnType<typeof toSessionEventMsgs>) {
  return dividers(eventsToMessages(events, SESSION));
}

/** Records in the shape Claude Code writes them, envelope and all. */
const CLAUDE_JSONL = [
  { type: "user", uuid: "a1", timestamp: "2026-06-15T09:40:12.101Z", message: { role: "user", content: "where do widths get decided?" } },
  { type: "assistant", uuid: "a2", parentUuid: "a1", timestamp: "2026-06-15T09:41:03.882Z", message: { role: "assistant", content: [{ type: "text", text: "in AppShell" }] } },
  // The next day: a calendar change, a full day apart so no timezone can collapse it.
  { type: "user", uuid: "a3", parentUuid: "a2", timestamp: "2026-06-16T09:11:44.007Z", message: { role: "user", content: "run the suite" } },
  { type: "assistant", uuid: "a4", parentUuid: "a3", timestamp: "2026-06-16T09:12:20.415Z", message: { role: "assistant", content: [{ type: "text", text: "running it" }] } },
  // Five hours later, same day: a gap, not a day change.
  { type: "user", uuid: "a5", parentUuid: "a4", timestamp: "2026-06-16T14:40:09.550Z", message: { role: "user", content: "what was left over?" } },
  { type: "assistant", uuid: "a6", parentUuid: "a5", timestamp: "2026-06-16T14:40:41.219Z", message: { role: "assistant", content: [{ type: "text", text: "two things" }] } },
]
  .map((r) => `${JSON.stringify(r)}\n`)
  .join("");

describe("an archived transcript's times", () => {
  it("dates a Claude archive from the file and earns the separators #447 draws", () => {
    const events = toSessionEventMsgs(SESSION, normalizeClaudeTranscript(CLAUDE_JSONL));
    expect(events.map((e) => e.ts)).toEqual([
      "2026-06-15T09:40:12.101Z",
      "2026-06-15T09:41:03.882Z",
      "2026-06-16T09:11:44.007Z",
      "2026-06-16T09:12:20.415Z",
      "2026-06-16T14:40:09.550Z",
      "2026-06-16T14:40:41.219Z",
    ]);
    // Two separators, and the flags are the whole difference: the first names a day because the
    // day changed, the second gives the clock time alone because it did not.
    expect(render(events)).toEqual([
      { at: "2026-06-16T09:11:44.007Z", dayChanged: true },
      { at: "2026-06-16T14:40:09.550Z", dayChanged: false },
    ]);
  });

  it("dates a Codex archive from the file too", () => {
    const lines = [
      { timestamp: "2026-06-15T09:40:12.101Z", type: "event_msg", payload: { type: "user_message", message: "where do widths get decided?" } },
      { timestamp: "2026-06-15T09:41:03.882Z", type: "event_msg", payload: { type: "agent_message", message: "in AppShell" } },
      // The next day, and a *prompt*: a divider sits above a human turn and nowhere else (#1062),
      // so an agent message alone — however much later — earns none.
      { timestamp: "2026-06-16T14:40:41.219Z", type: "event_msg", payload: { type: "user_message", message: "and the chat row's clock?" } },
    ];
    const events = toSessionEventMsgs(
      SESSION,
      lines.flatMap((l) => normalizeCodexRollout(JSON.stringify(l))),
    );
    expect(events.map((e) => e.ts)).toEqual([
      "2026-06-15T09:40:12.101Z",
      "2026-06-15T09:41:03.882Z",
      "2026-06-16T14:40:41.219Z",
    ]);
    expect(render(events)).toEqual([{ at: "2026-06-16T14:40:41.219Z", dayChanged: true }]);
  });

  /**
   * The regression this replaces, stated as the thing that must not come back. Records with no
   * `timestamp` are what an older archive's unstamped lines look like, and they still render — but
   * an epoch-dated transcript can never earn a separator, which is the whole report.
   */
  it("draws nothing at all when the file carried no stamps, and still renders every message", () => {
    const undated = [
      { type: "user", uuid: "b1", message: { role: "user", content: "where do widths get decided?" } },
      { type: "assistant", uuid: "b2", parentUuid: "b1", message: { role: "assistant", content: [{ type: "text", text: "in AppShell" }] } },
    ]
      .map((r) => `${JSON.stringify(r)}\n`)
      .join("");
    const events = toSessionEventMsgs(SESSION, normalizeClaudeTranscript(undated));
    expect(events.map((e) => e.ts)).toEqual(["1970-01-01T00:00:00.000Z", "1970-01-01T00:00:00.000Z"]);
    expect(eventsToMessages(events, SESSION)).toHaveLength(2);
    expect(render(events)).toEqual([]);
  });
});
