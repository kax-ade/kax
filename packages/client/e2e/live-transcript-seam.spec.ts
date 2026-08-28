import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * The seam on a **live** transcript, driven through the real `SessionPanel` and the real store.
 *
 * The unit tests hand `TranscriptThread` a prop; nothing there proves the panel finds the flag. This
 * is the wiring: `applyHistoryPage` puts a page in `SessionState.history` with `hasMore: true`, and the
 * bar has to appear inside the transcript's own scroll box - which needs a viewport with a height,
 * and a runtime that has actually published its window. jsdom has neither.
 *
 * Asserted on `data-` attributes rather than on the sentence, because the harness clicks by English
 * label and the copy is translated.
 *
 * A small file on purpose - CI shards by file.
 */
test("a paged live transcript marks its seam, with Claude's rewind caveat", async ({ page }) => {
  await gotoScenario(page, "live-transcript-seam");

  const seam = page.locator("[data-transcript-seam]");
  await expect(seam).toBeVisible();
  // The role, as the contract - not as proof of an announcement, which no test here can give.
  await expect(seam).toHaveAttribute("role", "status");
  // Claude's DAG is the one that can hand back a superseded draft when the winning sibling is above
  // the window, so the caveat is on this session and not on a Codex one.
  await expect(seam.locator("[data-seam-rewind-caveat]")).toBeVisible();

  // Inside the scroll box, above the messages - it is a place in the record, not a banner over it.
  const viewport = page.locator("[data-transcript-viewport]");
  await expect(viewport.locator("[data-transcript-seam]")).toHaveCount(1);
  // And the page it belongs to is really on screen: the seam is above transcript that was paged in,
  // not above an empty pane.
  await expect(page.getByText("Where did the chat list regress?", { exact: false }).first()).toBeVisible();
});

/** No history page, no claim: every other transcript in the app is in this state. */
test("an unpaged transcript marks nothing", async ({ page }) => {
  await gotoScenario(page, "session-transcript");
  await expect(page.locator("[data-transcript-viewport]")).toBeVisible();
  await expect(page.locator("[data-transcript-seam]")).toHaveCount(0);
});
