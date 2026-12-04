import { Session } from "node:inspector/promises";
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

  it("bounds the growth in conversion work between 1k and 8k events", async () => {
    const session = new Session();
    session.connect();
    try {
      // Count JavaScript block executions, including callbacks over derived data. CPU samples
      // also measured garbage collection and JIT work and varied independently of converter work.
      await session.post("Profiler.enable");
      await session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
      try {
        const conversionWork = async (turns: number): Promise<number> => {
          const events = transcript(turns);
          const messages = eventsToMessages(events, "s-1");
          const { result } = await session.post("Profiler.takePreciseCoverage");
          const converter = result.filter(({ url }) =>
            /[\\/]src[\\/]components[\\/]transcript[\\/]convert\.ts(?:[?#]|$)/.test(url));
          expect(converter, "scripts for convert.ts").not.toHaveLength(0);
          const blocks = converter.flatMap(({ functions }) => functions.flatMap(({ ranges }) => ranges));
          const executions = blocks.reduce((sum, block) => sum + block.count, 0);
          expect(executions, "execution counts for convert.ts").toBeGreaterThan(0);
          const expectedResults = events.flatMap(({ event }) => {
            if (event.kind !== "tool_result") return [];
            const { toolCallId, output } = event.data as { toolCallId: string; output: string };
            return [{ role: "tool", toolCallId, result: output, isError: false }];
          });
          expect(messages.filter((message) => message.role === "tool")).toEqual(expectedResults);
          return executions;
        };

        const small = await conversionWork(250);
        const large = await conversionWork(2000);
        // Linear work grows 8x. The margin allows more work per event in a long transcript
        // while a loop that scans prior calls for every result grows close to 64x.
        expect(large, `${small} versus ${large} converter block executions`).toBeLessThan(12 * small);
      } finally {
        await session.post("Profiler.stopPreciseCoverage");
      }
    } finally {
      session.disconnect();
    }
  });
});
