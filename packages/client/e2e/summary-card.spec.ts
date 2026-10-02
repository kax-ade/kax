/**
 * The session Summary card (#1031) in a real browser: the claims jsdom cannot make, because it lays
 * nothing out — the card pinned beside the text column without overlapping it, the ResizeObserver
 * switching modes as the panel changes width, the popover over the transcript, and two wide panes
 * each keeping their card hidden.
 */

import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

const card = "[data-testid='summary-card']";
const toggle = "[data-testid='summary-toggle']";

test.describe("the Summary card", () => {
  test("is pinned beside the text column in a wide panel, overlapping none of it", async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await gotoScenario(page, "session-summary-card-wide");
    await expect(page.locator(card)).toHaveAttribute("data-mode", "wide");
    await expect(page.locator(toggle)).toHaveAttribute("aria-expanded", "true");

    const box = (await page.locator(card).boundingBox())!;
    const header = (await page.locator(toggle).boundingBox())!;
    // Top right, below the header.
    expect(box.y).toBeGreaterThanOrEqual(header.y + header.height);
    expect(1440 - (box.x + box.width)).toBeLessThan(24);

    /*
      The conversation's column ends left of the card, with room to spare. Measured on the column's
      content box rather than on each paragraph's right edge (#1063): the text column is capped at
      `--chat-measure` and centred, so a short line ends where its words end and says nothing about
      where the column does. The claim is about the *column*, which is what must not run under the
      card.
    */
    const column = await page.locator("[data-transcript-viewport]").evaluate((node) => {
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return { left: rect.left + Number.parseFloat(style.paddingLeft), right: rect.right - Number.parseFloat(style.paddingRight) };
    });
    expect(column.right).toBeLessThanOrEqual(box.x - 8);
    // And it is the full measure, not a strip: the card's gutter did not eat the column.
    expect(column.right - column.left).toBeGreaterThan(700);

    /*
      No inline plan or agent frame anywhere in the transcript (#1063). The agent board and the
      running strip were deleted by #1050; the `[plan] 2/5` row survived it and is what the owner
      meant by "the frame of goals", so the assertion covers the machinery row, its testid and the
      fallback row a *missing* registration would draw.
    */
    await expect(page.locator("[data-testid='agent-board'], [data-testid='subagent-strip']")).toHaveCount(0);
    await expect(page.locator("[data-machinery-row='plan'], [data-testid='plan-part']")).toHaveCount(0);
    await expect(page.locator("[data-machinery-row='cadre-plan']")).toHaveCount(0);
    /*
      The card is what is pinned, and it holds every section the seeded session has: goals,
      subagents, the background command, outputs, the four git ones (branch, commits, changes, pull
      requests) and sources. Asserted as an exact set rather than a count, so a section that stopped
      drawing - or one that started - says which.
    */
    expect(
      await page.locator(`${card} [data-summary-section]`).evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("data-summary-section")),
      ),
    // `git-issues` (#1134): the fixture's commits reference #1063, which the fake forge resolves.
    ).toEqual(["plan", "subagents", "shells", "outputs", "git-branch", "git-commits", "git-changes", "git-prs", "git-issues", "sources"]);
    /*
      The three git sections are wrapped in one **group** (#1155, the owner: "branch + commits +
      changes should all belong to the 'Git' section ... and can be collapsed together"). Asserted
      here as well as in the unit test so a screenshot or a regression that unwrapped them in the
      real card - where the group is what the reader actually folds - says so.
    */
    const group = page.locator(`${card} [data-summary-group='git']`);
    await expect(group).toBeVisible();
    await expect(group.locator("[data-summary-section='git-branch']")).toHaveCount(1);
    await expect(group.locator("[data-summary-section='git-issues']")).toHaveCount(0);
    await expect(page.locator(`${card} [data-summary-section='plan']`)).toBeVisible();
  });

  /*
    **The column does not change when the card closes** (#1063, the owner: "so that closing the panel
    will not change the chat width"). It used to widen by the card's whole reserve. The gutter is
    reserved for as long as the pane is *wide*, so the text stays exactly where it was - measured on
    both edges here, and on the whole box in `chat-measure.spec.ts`.
  */
  /**
   * The owner's rule (#1063, the coordinator): "if no plan / sub agent, the empty panel should still
   * be shown". A one-message-old chat in a wide panel pins the card like any other, and the three
   * sections the owner named each carry a quiet line rather than the card being absent or blank.
   */
  test("is pinned in a wide panel even with nothing to summarise", async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await gotoScenario(page, "session-summary-card-empty");
    await expect(page.locator(card)).toHaveAttribute("data-mode", "wide");
    await expect(page.locator(toggle)).toHaveAttribute("aria-expanded", "true");
    /*
      **Outputs alone.** Goals, Loop and Subagents have nothing in this scenario and are hidden
      (owner, 2026-10-01: "if goal / loop / subagent are empty, hide this section in the panel"),
      which is a reversal of the always-present sections #1063 shipped. Outputs keeps its empty line:
      a chat that has written nothing yet is what that line is about, and it is the one section whose
      emptiness is the reader's next question.
    */
    const sections = await page
      .locator(`${card} [data-summary-section]`)
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-summary-section")));
    expect(sections).toEqual(["outputs"]);
    await expect(page.locator(`${card} [data-summary-section='outputs']`)).toContainText("No files written yet");
    // And below the breakpoint it is still hidden until asked for, empty or not.
    await page.setViewportSize({ width: 900, height: 900 });
    await expect(page.locator(card)).toHaveCount(0);
    await expect(page.locator(toggle)).toHaveAttribute("data-mode", "narrow");
  });

  test("closes from its own button and hands focus to the toggle, without moving the text", async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await gotoScenario(page, "session-summary-card-wide");
    const before = await page.locator("[role='log'] p").first().boundingBox();
    await page.locator("[data-testid='summary-close']").click();
    await expect(page.locator(card)).toHaveCount(0);
    await expect(page.locator(toggle)).toBeFocused();
    await expect(page.locator(toggle)).toHaveAttribute("aria-expanded", "false");
    const after = await page.locator("[role='log'] p").first().boundingBox();
    expect(after!.x).toBeCloseTo(before!.x, 0);
    expect(after!.width).toBeCloseTo(before!.width, 0);
    // And the gutter is still reserved: the column did not slide under where the card was.
    const pane = (await page.locator("[data-transcript-viewport]").boundingBox())!;
    expect(after!.x + after!.width).toBeLessThanOrEqual(pane.x + pane.width + 1);
  });

  test("follows the panel's own width: hidden below the breakpoint, a popover over the transcript from the toggle", async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await gotoScenario(page, "session-summary-card-wide");
    await expect(page.locator(card)).toHaveAttribute("data-mode", "wide");

    await page.setViewportSize({ width: 900, height: 900 });
    await expect(page.locator(card)).toHaveCount(0);
    await expect(page.locator(toggle)).toHaveAttribute("data-mode", "narrow");
    await expect(page.locator(toggle)).toHaveAttribute("aria-expanded", "false");

    await page.locator(toggle).click();
    const popover = page.locator(card);
    await expect(popover).toHaveAttribute("data-mode", "narrow");
    await expect(popover).toBeFocused();
    // Over the transcript, not beside it: the two boxes intersect.
    const box = (await popover.boundingBox())!;
    const log = (await page.locator("[role='log']").boundingBox())!;
    expect(box.x).toBeLessThan(log.x + log.width);
    expect(box.y).toBeLessThan(log.y + log.height);

    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
    await expect(page.locator(toggle)).toBeFocused();

    await page.locator(toggle).click();
    await expect(popover).toBeVisible();
    // A press on the transcript's left edge, well clear of the popover on the right.
    await page.locator("[role='log']").click({ position: { x: 24, y: 200 } });
    await expect(popover).toHaveCount(0);
  });

  test("is hidden in each of two panes side by side, however wide, and each pane opens its own", async ({ page }) => {
    // 3000, not 2400: two panes of 1500 clear the 1448 breakpoint individually. See the assertion below.
    await page.setViewportSize({ width: 3000, height: 900 });
    await gotoScenario(page, "session-summary-card-multi");
    const toggles = page.locator(toggle);
    await expect(toggles).toHaveCount(2);
    await expect(page.locator(card)).toHaveCount(0);
    for (const index of [0, 1]) {
      await expect(toggles.nth(index)).toHaveAttribute("data-mode", "narrow");
      await expect(toggles.nth(index)).toHaveAttribute("aria-expanded", "false");
    }
    /*
      Each pane is above the breakpoint on its own: the second pane is what keeps the cards hidden.

      **The width asserted has to be the real breakpoint, not a remembered literal.** It was 1100
      while the column reserved a gutter; since 2026-10-01 the card pins only where the margin
      beside the centred column holds it, which is `SUMMARY_CARD_BREAKPOINT_PX`. That moved from
      1384 to 1448 when `--chat-measure` went from 46rem to 50rem on 2026-10-02, and the panes had
      to widen with it: two panes at 2800px are 1400px each, which is now *below* the breakpoint, so
      this case would have passed for the wrong reason - hidden for being too narrow rather than for
      having a neighbour, which is the single-panel rule and not this one.

      1500 per pane puts them back above it: 3000px, two panes of 1500.
    */
    const widths = await page.locator("[role='log']").evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().width));
    for (const width of widths) expect(width, "each pane must clear the breakpoint on its own").toBeGreaterThanOrEqual(1448);

    await toggles.nth(1).click();
    await expect(page.locator(card)).toHaveCount(1);
    await expect(toggles.nth(1)).toHaveAttribute("aria-expanded", "true");
    await expect(toggles.nth(0)).toHaveAttribute("aria-expanded", "false");
  });
});
