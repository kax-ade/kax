import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEventMsg, SessionRoundSummaryMsg } from "@cadre/protocol";

import { TOOLTIP_SHOW_DELAY_MS } from "../ui/tooltip.js";
import { indexedRoundSummary } from "./roundHistory.js";
import { SUMMARY_ANSWER_LIMIT, roundSummaryAt, summaryText, type RoundMessageLike } from "./rounds.js";
import { TranscriptRuntimeProvider, TranscriptThread } from "./Transcript.js";

/**
 * The panel a hovered rail dot opens: the round's question, its final answer and when it ran,
 * trimmed so a long reply cannot cover the transcript.
 */

const text = (body: string) => ({ type: "text", text: body });
const tool = () => ({ type: "tool-call", toolName: "Bash" });
const user = (id: string, body: string, span?: { startedAt: string; endedAt: string }): RoundMessageLike => ({
  id, role: "user", content: [text(body)], metadata: { custom: span === undefined ? {} : { round: span } },
});
const agent = (id: string, ...content: unknown[]): RoundMessageLike => ({ id, role: "assistant", content });

describe("summaryText", () => {
  it("drops markdown markup and joins the lines into one paragraph", () => {
    expect(summaryText("# Done\n\n- **built** the `client`\n```sh\npnpm build\n```\n> quoted", 200))
      .toBe("Done built the client pnpm build quoted");
  });

  // Codex review: markup stripped inside a fence changed the code it quoted.
  it("keeps code inside a fence as written, dropping only the fences", () => {
    expect(summaryText("Use:\n```py\nresult = base ** exponent\n- 1\n```\nDone.", 200))
      .toBe("Use: result = base ** exponent - 1 Done.");
  });

  it("keeps underscores, which are as often an identifier as emphasis", () => {
    expect(summaryText("renamed snake_case_name", 200)).toBe("renamed snake_case_name");
  });

  it("cuts at the limit in code points, with an ellipsis", () => {
    expect(summaryText("a".repeat(30), 10)).toBe(`${"a".repeat(10)}…`);
    // An emoji is one code point and two UTF-16 units: the cut must not split it.
    expect(summaryText("😀".repeat(5), 3)).toBe("😀😀😀…");
  });
});

describe("roundSummaryAt", () => {
  const span = { startedAt: "2026-09-01T10:00:00.000Z", endedAt: "2026-09-01T10:02:04.000Z" };

  it("says the question, the final answer and the span", () => {
    const messages = [user("u1", "run the suite", span), agent("a1", text("Running it."), tool(), text("Green."), text("All 3358 passed."))];
    expect(roundSummaryAt(messages, 0)).toEqual({
      prompt: "run the suite",
      // The answer is the run of text after the last tool call, not the paragraph before it.
      answer: "Green. All 3358 passed.",
      startedAt: span.startedAt,
      endedAt: span.endedAt,
    });
  });

  it("stops at the next prompt", () => {
    const messages = [user("u1", "one", span), agent("a1", text("first")), user("u2", "two"), agent("a2", text("second"))];
    expect(roundSummaryAt(messages, 0)?.answer).toBe("first");
    expect(roundSummaryAt(messages, 2)?.answer).toBe("second");
  });

  it("has no answer for a round that ended on work, and no end before anything answered", () => {
    const summary = roundSummaryAt([user("u1", "go", { startedAt: span.startedAt, endedAt: span.startedAt }), agent("a1", tool())], 0);
    expect(summary?.answer).toBeUndefined();
    expect(summary?.endedAt).toBeUndefined();
  });

  it("trims a long answer to its limit", () => {
    const answer = roundSummaryAt([user("u1", "go"), agent("a1", text("word ".repeat(400)))], 0)?.answer;
    expect([...answer!].length).toBeLessThanOrEqual(SUMMARY_ANSWER_LIMIT + 1);
    expect(answer!.endsWith("…")).toBe(true);
  });

  it("describes nothing at an agent message that does not open a round", () => {
    expect(roundSummaryAt([user("u1", "go"), agent("a1", text("x"))], 1)).toBeUndefined();
  });
});

describe("indexedRoundSummary", () => {
  const event = (seq: number, kind: string, data: unknown) => ({ seq, ts: "2026-09-01T10:00:00.000Z", event: { kind, data } }) as SessionRoundSummaryMsg["head"];

  it("reads the question and every reply block off the daemon's previews", () => {
    const round = {
      id: "r1", head: event(0, "user_message", { text: "ship it" }), tail: event(9, "assistant_text", { text: "Merged." }),
      prompt: event(0, "user_message", { text: "ship it" }),
      responses: [event(8, "assistant_text", { text: "Opened #12." }), event(9, "assistant_text", { text: "Merged." })],
      startedAt: "2026-09-01T10:00:00.000Z", endedAt: "2026-09-01T10:05:00.000Z", toolCalls: 3, complete: true, truncated: false,
    } as SessionRoundSummaryMsg;
    expect(indexedRoundSummary(round)).toEqual({
      prompt: "ship it", answer: "Opened #12. Merged.",
      startedAt: "2026-09-01T10:00:00.000Z", endedAt: "2026-09-01T10:05:00.000Z",
    });
  });
});

describe("the panel a hovered dot opens", () => {
  afterEach(() => { vi.useRealTimers(); });
  const SESSION = "s-1";
  const events: SessionEventMsg[] = [
    { type: "session.event", sessionId: SESSION, seq: 0, ts: "2026-09-01T10:00:00.000Z", event: { kind: "user_message", data: { userId: "u", name: "You", text: "run the suite" } } },
    { type: "session.event", sessionId: SESSION, seq: 1, ts: "2026-09-01T10:00:05.000Z", event: { kind: "tool_call", data: { toolCallId: "t-1", name: "Bash", input: { command: "pnpm test" } } } },
    { type: "session.event", sessionId: SESSION, seq: 2, ts: "2026-09-01T10:02:00.000Z", event: { kind: "tool_result", data: { toolCallId: "t-1", output: "3358 passed" } } },
    { type: "session.event", sessionId: SESSION, seq: 3, ts: "2026-09-01T10:02:04.000Z", event: { kind: "assistant_text", data: { text: "Green, **every** test passed." } } },
  ];

  it("shows the question, the final answer and the time, once the pointer has rested", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    render(<TranscriptRuntimeProvider sessionId={SESSION} events={events}><TranscriptThread running={false} /></TranscriptRuntimeProvider>);
    const dot = document.querySelector<HTMLElement>("[data-round-dot]")!;
    fireEvent.pointerEnter(dot.parentElement!);
    expect(document.querySelector("[data-round-summary]")).toBeNull();
    act(() => { vi.advanceTimersByTime(TOOLTIP_SHOW_DELAY_MS); });
    const panel = document.querySelector<HTMLElement>("[data-round-summary]");
    expect(panel).not.toBeNull();
    expect(panel!.querySelector("[data-round-summary-question]")!.textContent).toBe("run the suite");
    expect(panel!.querySelector("[data-round-summary-answer]")!.textContent).toBe("Green, every test passed.");
    // The clock is the host's locale, so only the span is pinned: 10:00:00 to 10:02:04.
    expect(panel!.querySelector("[data-round-summary-when]")!.textContent).toMatch(/· 2m 4s$/);
    // The native tooltip it replaced would draw a second box over this one.
    expect(dot.getAttribute("title")).toBeNull();
  });
});
