import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import type { SessionEventMsg } from "@cadre/protocol";
import { TranscriptRuntimeProvider, TranscriptThread } from "./Transcript.js";

/**
 * The seam on a **live** transcript: the record on screen starts mid-conversation, and says so.
 *
 * `session.history` (PR #479) put the flag on the wire and in the store and deliberately rendered
 * nothing, to keep out of the way of the archive seam bar landing in the same week. So the live path
 * paged older history in and never told the reader where the record began - the design's policy is
 * "prune what we can, mark the seam", and only the first half of it shipped.
 *
 * Its own small file rather than a block in `Transcript.test.tsx`: CI shards by file, and that one is
 * already the largest in the directory.
 */

function evt(seq: number, text: string): SessionEventMsg {
  return {
    type: "session.event",
    sessionId: "s-1",
    seq,
    ts: "2026-06-08T10:00:00Z",
    event: { kind: "user_message", data: { text } },
  };
}

/** Long enough that the window has to hold something back: {@link WINDOW_STEP} is 120. */
function manyEvents(count: number): SessionEventMsg[] {
  return Array.from({ length: count }, (_, i) => evt(i, `turn ${i}`));
}

function mount(events: SessionEventMsg[], seam?: { vendor?: "claude" | "codex" | "gemini" }) {
  return render(
    <TranscriptRuntimeProvider events={events} sessionId="s-1">
      <TranscriptThread seam={seam} />
    </TranscriptRuntimeProvider>,
  );
}

describe("live transcript seam", () => {
  /**
   * **The whole change.** Drop `<TranscriptSeamAtStart>` from the viewport, or the `seam` prop from
   * `TranscriptThread`, and this goes red.
   */
  it("marks the seam once the window has nothing left to hold back", () => {
    const { container } = mount([evt(0, "the oldest thing held"), evt(1, "and the newest")], { vendor: "claude" });

    const seam = container.querySelector("[data-transcript-seam]");
    expect(seam).not.toBeNull();
    // The role is asserted because it is the contract, not because this proves an announcement: no
    // test here drives a screen reader, and an already-populated live region being *inserted* is
    // announced inconsistently across them. What is guaranteed is the reading order - the words are
    // ordinary text inside the `role="log"` viewport, at the place in the record they describe.
    expect(seam?.getAttribute("role")).toBe("status");
    expect(seam?.textContent).toContain("Earlier history is above this line");
  });

  /**
   * The one residual a marker cannot remove, on the one vendor it applies to: a rewind whose winning
   * sibling lies above the window resolves to the loser, so an edited prompt can appear twice up
   * there. Claude's transcript is a DAG; Codex's lines are independent, and warning about a fork it
   * cannot have would be a false alarm.
   */
  it("caveats Claude's rewinds and not Codex's", () => {
    const claude = mount([evt(0, "hello")], { vendor: "claude" });
    expect(claude.container.querySelector("[data-seam-rewind-caveat]")).not.toBeNull();
    claude.unmount();

    const codex = mount([evt(0, "hello")], { vendor: "codex" });
    // The seam itself is still there - so the absence below is the vendor branch, not a bar that
    // failed to render for some unrelated reason.
    expect(codex.container.querySelector("[data-transcript-seam]")).not.toBeNull();
    expect(codex.container.querySelector("[data-seam-rewind-caveat]")).toBeNull();
  });

  /**
   * A vendor the client has no summary for withholds the caveat rather than guessing one. Same
   * reason as the Codex branch: an unfounded warning about duplicated prompts is a defect, not a
   * safe default.
   */
  it("withholds the caveat when the vendor is unknown", () => {
    const { container } = mount([evt(0, "hello")], {});
    expect(container.querySelector("[data-transcript-seam]")).not.toBeNull();
    expect(container.querySelector("[data-seam-rewind-caveat]")).toBeNull();
  });

  /**
   * No `session.history` page has come back, so nothing has said the record is partial. Every
   * transcript in the app is in this state until a reader scrolls to the top of one, so a bar here
   * would be a bar on all of them.
   */
  it("says nothing until a page has reported a seam", () => {
    const { container } = mount([evt(0, "hello")]);
    // Positive first, so the absence below cannot be an empty render passing for a pass.
    expect(container.querySelector("[data-transcript-window]")).not.toBeNull();
    expect(container.querySelector("[data-transcript-seam]")).toBeNull();
  });

  /**
   * **The bar claims to be the boundary of what is loaded, so it may only sit where that boundary
   * is.** While the window holds messages back, the top of the viewport's content is the top of the
   * *window* - the seam is further up, behind messages this client already has - and a marker there
   * would tell the reader that everything above it is unloaded when in fact it is one scroll away.
   *
   * `data-holding-back` is asserted alongside, because without it this case passes on any render
   * that produced no seam for any reason at all.
   */
  it("does not claim the boundary while the window is holding messages back", () => {
    const { container } = mount(manyEvents(200), { vendor: "claude" });

    const marker = container.querySelector("[data-transcript-window]");
    expect(marker?.getAttribute("data-holding-back")).toBe("80");
    expect(container.querySelector("[data-transcript-seam]")).toBeNull();
  });
});
