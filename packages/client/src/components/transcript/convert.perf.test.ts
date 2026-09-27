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

  it("does not degrade super-linearly between 1k and 8k events", () => {
    // The failure mode worth fencing: an O(n^2) pairing pass reads as "fine in tests, blank window
    // on a real conversation", because test fixtures are short and real transcripts are not.
    //
    // 8x the input: linear is 8x the time, pure quadratic 64x. A limit of 24 leaves 3x for
    // constants and noise, and still catches a quadratic term costing only about half the linear
    // work at the small size - a narrower 4x spread (500 vs 2000 turns, limit 12) let one of up to
    // twice the linear work through.
    const small = transcript(250);
    const large = transcript(2000);
    // Each sample repeats the conversion so that even the small one is several milliseconds: a
    // single ~1ms sample is at the mercy of one preemption, and of timer resolution.
    const REPS = 8;
    const timeOf = (events: SessionEventMsg[]): number => {
      const started = performance.now();
      for (let rep = 0; rep < REPS; rep += 1) eventsToMessages(events, "s-1");
      return performance.now() - started;
    };
    // Warm, so the first run's JIT does not read as the small case being slow.
    timeOf(small);
    timeOf(large);

    // **Interleaved rounds, fastest per size.** Scheduling noise only ever adds time, so the
    // minimum estimates the real cost; alternating the sizes means a burst of contention on the
    // shared self-hosted Mac lands on both rather than on one size's whole block. That burst is how
    // a one-shot version of this failed there (1.0ms vs 22.4ms, #754's first macOS nightly) with no
    // change to `convert`. A genuinely quadratic pass is slow in every round, so it still fails.
    let smallMs = Number.POSITIVE_INFINITY;
    let largeMs = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 7; round += 1) {
      smallMs = Math.min(smallMs, timeOf(small));
      largeMs = Math.min(largeMs, timeOf(large));
    }
    const ratio = largeMs / smallMs;
    expect(ratio, `250 turns ${smallMs.toFixed(1)}ms vs 2000 turns ${largeMs.toFixed(1)}ms (x${REPS})`)
      .toBeLessThan(24);
  });
});
