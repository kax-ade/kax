import { expect, test } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { gotoScenario } from "./_ready";

/**
 * **The interface-mode badge, on the two claims a unit test cannot make.**
 *
 * The badge replaced a standing banner: every chat session used to open with four lines about the
 * Preview pty gate above its transcript. `SessionModeBadge.test.tsx` covers what it says and when;
 * what needs a browser is *reachability* - that the disclosure opens from the keyboard rather than
 * only under a pointer, and that the panel it opens is inside the pane rather than clipped by it.
 *
 * The second one is a regression, not a hypothetical: anchored to the badge, a 20rem panel in a 17rem
 * pane hung off the left edge and lost the first four characters of every line. A paragraph moved
 * out of the way is fine; a paragraph cut in half is the information having been deleted.
 */
const GATE = /not available in this release/;

function badge(page: Page) {
  // By `data-testid`, not by the accessible name: the name is translated, and a selector on it is a
  // spec that passes in English and hangs in Chinese.
  return page.locator("[data-testid='session-mode-badge'] button");
}

function panel(page: Page) {
  // Its own testid, not a descendant selector on the badge: the panel is portaled to `document.body`
  // so that no ancestor's `overflow` can clip it (see `placePanel`, and `session-mode-badge-layer`
  // for the defect), which puts it outside the badge's subtree.
  return page.locator("[data-testid='session-mode-badge-panel']");
}

test("the gate paragraph is folded away, and the keyboard alone opens and closes it", async ({ page }) => {
  await gotoScenario(page, "session-mode-badge");

  await expect(badge(page)).toHaveText("Chat");
  await expect(page.getByText(GATE)).toHaveCount(0);
  // Not a tooltip: a `title` carrying this paragraph would be reachable by pointer and by nothing
  // else, which is the failure mode the disclosure exists to avoid.
  await expect(badge(page)).not.toHaveAttribute("title", /./);

  // Focused and pressed - no click anywhere in this test.
  await badge(page).focus();
  await page.keyboard.press("Enter");
  await expect(panel(page)).toContainText(GATE);
  await expect(badge(page)).toHaveAttribute("aria-expanded", "true");
  await expect(badge(page)).toHaveAttribute("aria-controls", await panel(page).evaluate((el) => el.id));

  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  // ...and the focus came back, so a keyboard reader is not dropped at the top of the document.
  await expect(badge(page)).toBeFocused();
});

test("the opened panel stays inside a pane narrower than it is", async ({ page }) => {
  await gotoScenario(page, "session-mode-badge-narrow");

  // The panel's containing block is the header row, which is the width of the pane.
  // The nearest enclosing div: the name now sits in a content-sized cell (`[data-session-title]`).
  const row = page.getByLabel("session name").locator("xpath=ancestor::div[1]");
  const pane = await row.boundingBox();
  const opened = await panel(page).boundingBox();
  expect(pane, "the session header never rendered").not.toBeNull();
  expect(opened, "the disclosure never opened - did the scenario fixture find the badge?").not.toBeNull();

  // Both edges, because only the left one was ever wrong and an assertion on one edge would go on
  // passing if the anchor flipped.
  expect(opened!.x).toBeGreaterThanOrEqual(pane!.x);
  expect(opened!.x + opened!.width).toBeLessThanOrEqual(pane!.x + pane!.width);
  // And the text is really in there rather than the box merely being small.
  await expect(panel(page)).toContainText(GATE);
});
