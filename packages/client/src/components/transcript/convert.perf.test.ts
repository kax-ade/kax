import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";

import { eventsToMessages } from "./convert.js";

/**
 * What opening a long conversation costs the main thread.
 *
 * `convert` runs over the **whole** event array, deliberately — the windowing below it slices
 * messages, not events, so that a `tool_result` whose call is above the window still folds instead
 * of rendering as an orphan (see `Transcript.test.tsx`'s windowing cases). That is correct and this
 * does not argue with it. What it measures is the consequence: the cost is paid per open and again
 * on every new array identity, on the thread that also has to paint.
 *
 * A budget rather than a benchmark. The number is loose on purpose — CI machines vary by more than
 * 2x — so this fails only for an order-of-magnitude regression, which is the kind that turns
 * "opening a session is slow" into "the window is blank".
 */
function transcript(turns: number): SessionEventMsg[] {
  const events: SessionEventMsg[] = [];
  let seq = 0;
  const push = (kind: string, data: unknown): void => {
    events.push({
      type: "session.event",
      sessionId: "s-1",
      seq: seq++,
      ts: new Date(1_760_000_000_000 + seq * 1000).toISOString(),
      event: { kind, data },
    } as unknown as SessionEventMsg);
  };
  for (let i = 0; i < turns; i += 1) {
    push("user_message", { text: `do the thing ${i}` });
    push("assistant_text", { text: `Here is a paragraph of reply ${i}.\n\nAnd a second one.` });
    push("tool_call", {
      toolCallId: `t-${i}`,
      name: "Read",
      input: { file_path: `packages/client/src/components/File${i}.tsx` },
    });
    push("tool_result", {
      toolCallId: `t-${i}`,
      output: Array.from({ length: 40 }, (_, n) => `line ${n} of the result for call ${i}`).join("\n"),
    });
  }
  return events;
}

describe("convert cost", () => {
  it("converts a long conversation well inside a frame budget", () => {
    // 2,000 turns is 8,000 events — the shape of this machine's longest real transcripts.
    const events = transcript(2000);
    expect(events).toHaveLength(8000);

    const started = performance.now();
    const messages = eventsToMessages(events, "s-1");
    const elapsed = performance.now() - started;

    expect(messages.length).toBeGreaterThan(0);
    // 2 seconds. Generous by design; the point is to catch a change that makes this quadratic.
    expect(elapsed, `convert took ${Math.round(elapsed)}ms for ${events.length} events`)
      .toBeLessThan(2000);
  });

  it("does not degrade super-linearly between 2k and 8k events", () => {
    // The failure mode worth fencing: an O(n^2) pairing pass reads as "fine in tests, blank window
    // on a real conversation", because test fixtures are short and real transcripts are not.
    const small = transcript(500);
    const large = transcript(2000);

    const timeOf = (events: SessionEventMsg[]): number => {
      const started = performance.now();
      eventsToMessages(events, "s-1");
      return performance.now() - started;
    };
    // Warm, so the first run's JIT does not read as the small case being slow.
    timeOf(small);
    timeOf(large);

    const smallMs = Math.max(timeOf(small), 0.5);
    const largeMs = timeOf(large);
    const ratio = largeMs / smallMs;
    // 4x the input for at most 12x the time. Linear is 4x; this leaves room for constants and for
    // a noisy runner without admitting a quadratic.
    expect(ratio, `500 turns ${smallMs.toFixed(1)}ms vs 2000 turns ${largeMs.toFixed(1)}ms`)
      .toBeLessThan(12);
  });
});
