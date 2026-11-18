import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";

import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { ImageReaderProvider } from "../chatImages/source.js";
import { TranscriptRuntimeProvider, TranscriptThread } from "./Transcript.js";

/**
 * #1062: the agent's closing message after its last tool call went missing from a finished round,
 * leaving only the per-turn summary cards (edited files, images) where the answer should be.
 *
 * **The cause was an aside that arrives after the answer.** Claude Code writes an `away_summary`
 * ("Session summary") record minutes after a turn ends, and an interrupt or compaction notice lands
 * the same way. `tailIndexOf` read any non-text part following the answer as "the round ended on
 * work", so the round lost its answer, the closing paragraph was classified as intermediate work,
 * and folding the finished round hid it. The fixtures below are the event sequence a real Claude
 * transcript on this machine normalizes to — `turn_duration` and `away_summary` included — rather
 * than a tidied-up version of it.
 *
 * The invariant, asserted throughout: every assistant text block is rendered, in order relative to
 * its tool calls, and the per-turn summary sections come after the round's last content.
 */

const T0 = Date.UTC(2026, 8, 29, 15, 31, 0);

/** An image block in a tool result — one of the three shapes `turnImages.ts` reads. */
const IMAGE_BLOCK = JSON.stringify([
  { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
]);

/** One round: a prompt, a call that leaves an image behind, then whatever `tail` adds. */
function round(tail: Array<[SessionEventMsg["event"]["kind"], unknown]>, session: string): SessionEventMsg[] {
  const head: Array<[SessionEventMsg["event"]["kind"], unknown]> = [
    ["user_message", { userId: "u", name: "You", text: "draw the chart" }],
    ["status", { phase: "thinking", detail: "Plotting it with matplotlib." }],
    ["tool_call", { toolCallId: "t-1", name: "Bash", input: { command: "python plot.py" } }],
    ["tool_result", { toolCallId: "t-1", output: IMAGE_BLOCK }],
  ];
  return [...head, ...tail].map(([kind, data], seq) => ({
    type: "session.event",
    sessionId: session,
    seq,
    ts: new Date(T0 + seq * 1000).toISOString(),
    event: { kind, data },
  }));
}

const CLOSER = "Revenue doubled in Q3; the chart is attached.";

function mount(evts: SessionEventMsg[], session = "s-1") {
  return render(
    <AppProvider value={{ store: createSessionStore(), controller: {} as Controller }}>
      {/* The transcript reads its own machine out of the store, so the reader is injected the way
          `ChatImages.test.tsx` injects one rather than through a `FileLinkHost`. */}
      <ImageReaderProvider value={{ read: async () => new Uint8Array([1, 2, 3]) } as never}>
        <TranscriptRuntimeProvider events={evts} sessionId={session}>
          <TranscriptThread running={false} />
        </TranscriptRuntimeProvider>
      </ImageReaderProvider>
    </AppProvider>,
  );
}

/** The deepest element whose own text includes `needle`. */
function nodeWith(needle: string): Element {
  const all = [...document.querySelectorAll("[data-round] *")].filter((el) => el.textContent?.includes(needle));
  const found = all.at(-1);
  if (!found) throw new Error(`"${needle}" is not on screen:\n${document.body.textContent}`);
  return found;
}

const before = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

/**
 * A session per test.
 *
 * The reader's expand/collapse choice is remembered per round **and per session**
 * (`store/roundMemory.ts`), and every fixture here opens with the same prompt at the same `seq` —
 * so a shared id would let one test's click decide the next test's fold.
 */
let n = 0;
const nextSession = () => `s-${(n += 1)}`;

const outcomeOf = () => document.querySelector("[data-round-outcome]")?.textContent ?? "";
const imagesCard = () =>
  document.querySelector('[data-turn-summary-section="images"]') as Element | null;

describe("a round's closing message after its last tool call (#1062)", () => {
  it("is shown when a turn_duration and a session summary arrive after it", () => {
    const session = nextSession();
    mount(
      round([
        ["assistant_text", { text: CLOSER }],
        ["status", { phase: "turn_duration" }],
        ["status", { phase: "away_summary", detail: "You asked for a chart; it is drawn." }],
      ], session),
      session,
    );
    const closer = nodeWith(CLOSER);
    // Before the summary: the card is what the turn left behind, not what it said.
    expect(imagesCard()).not.toBeNull();
    expect(before(closer, imagesCard()!)).toBe(true);
    // A turn that answered did not stop mid-work, so it must not be called cancelled either.
    expect(outcomeOf()).not.toMatch(/cancelled/);
  });

  /**
   * **Visibility, not presence.** The failure this fixes was a paragraph that was in the message
   * entirely — it was classified as *work* and folded with the round — so a test that only asked
   * whether the text was somewhere in the DOM would have passed on the broken build. The collapsed
   * round is therefore the assertion that matters, and `nodeWith` walks to the deepest element so the
   * thing it checks is what a reader reads.
   *
   * The trailing `away_summary` is what makes it the reported shape rather than a tidied one.
   */
  it("is shown, open, with the round still folded and the aside trailing it", () => {
    const session = nextSession();
    mount(
      round(
        [
          ["assistant_text", { text: "I did the thing." }],
          ["assistant_text", { text: CLOSER }],
          ["status", { phase: "away_summary", detail: "recap" }],
        ],
        session,
      ),
      session,
    );
    // Folded: the header's control says so, and the tool row it would reveal is not on screen.
    expect(document.querySelector("[data-round-header] button")?.getAttribute("aria-expanded")).toBe("false");
    const closer = nodeWith(CLOSER);
    const style = getComputedStyle(closer as HTMLElement);
    expect(style.display).not.toBe("none");
    expect(style.visibility).not.toBe("hidden");
    // Every paragraph of the answer, in order, after the work and before the summary.
    expect(before(nodeWith("I did the thing."), closer)).toBe(true);
    expect(before(closer, imagesCard()!)).toBe(true);
  });

  it("keeps every paragraph of an answer that an interrupt notice follows", () => {
    const session = nextSession();
    mount(
      round([
        ["assistant_text", { text: "First paragraph of the answer." }],
        ["assistant_text", { text: CLOSER }],
        ["status", { phase: "interrupted" }],
      ], session),
      session,
    );
    expect(before(nodeWith("First paragraph of the answer."), nodeWith(CLOSER))).toBe(true);
    expect(outcomeOf()).not.toMatch(/cancelled/);
  });

  it("keeps the last tool visible when a finished round ends on a thought", () => {
    const session = nextSession();
    mount(round([["status", { phase: "thinking", detail: "Nothing left to change." }]], session), session);
    expect(document.body.textContent).toContain("python plot.py");
    expect(document.body.textContent).not.toContain("Nothing left to change.");
  });
});

/** The other half of the rule: a round that really did stop on a call still has no answer. */
describe("a round that ends on a tool call (#1062)", () => {
  it("is inferred cancelled, and its closing text is work rather than an answer", () => {
    const session = nextSession();
    mount(
      round([
        ["assistant_text", { text: "Let me also check the axis labels." }],
        ["tool_call", { toolCallId: "t-3", name: "Bash", input: { command: "grep label plot.py" } }],
        ["tool_result", { toolCallId: "t-3", output: "plot.py:12: ax.set_ylabel(" }],
        ["status", { phase: "away_summary", detail: "recap" }],
      ], session),
      session,
    );
    expect(outcomeOf()).toMatch(/cancelled/);
    // Folded to the round's last act, which is the unfinished call — not the sentence that
    // introduced it, which is work.
    expect(document.body.textContent).not.toContain("Let me also check the axis labels.");
    expect(imagesCard()).not.toBeNull();
  });
});
