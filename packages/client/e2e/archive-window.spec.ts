import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * A windowed archive, in a real browser, because the two things that make the window usable are
 * things jsdom cannot have: a scroll box with a height, and assistant-ui's runtime republishing a
 * grown message list into a laid-out DOM.
 *
 * A small file on purpose - CI shards by file.
 */
test("a windowed archive renders its tail, its seam, and the step above it", async ({ page }) => {
  await gotoScenario(page, "archive-windowed");

  // The tail is on screen - which is the whole change: before this, an archive over the ceiling
  // rendered nothing at all.
  await expect(page.getByText("And the chat row's title cell has no", { exact: false }).first()).toBeVisible();
  // And it says so, rather than passing a suffix off as the conversation.
  const seam = page.locator("[data-archive-seam]");
  await expect(seam).toContainText("Earlier history is above this line");

  const viewport = page.locator("[data-transcript-viewport]");
  const before = (await viewport.innerText()).length;

  await page.getByRole("button", { name: "Load earlier history" }).click();

  // One step further up the file, prepended *above* what was already there: the transcript grew and
  // the tail the reader was looking at is still on screen.
  await expect.poll(async () => (await viewport.innerText()).length).toBeGreaterThan(before);
  await expect(page.getByText("And the chat row's title cell has no", { exact: false }).first()).toBeVisible();
  await expect(seam).toContainText("Earlier history is above this line");
});
