/**
 * The input box is as wide as the chat (#1085), in a real browser.
 *
 * The owner's words: "the user input box width should be same as chat UI width." The text column is
 * `--chat-measure` wide and centred with the Summary card's gutter held out of it (#1063,
 * `chat-measure.spec.ts`); this asserts that the composer's card has **the same left and right edges**
 * as that column - not a similar width somewhere else in the pane.
 *
 * The column is read off the transcript's first row, a direct child of the scroll box, rather than
 * off the scroll box's padding: that is the box the reader actually sees text in, and it includes the
 * round rail's offset when a conversation has one - the one case where the two containers genuinely
 * differ, and the reason `session-queued-messages` (several rounds) is in the matrix.
 *
 * Every case runs with the Summary card open and closed, because the gutter is reserved by *mode*: a
 * composer that reserved it only while the card was open would pass one half and fail the other.
 */

import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { assertEveryPane, column, edgesOf, expectAligned, inputBox, panels } from "./_composer-column.js";

const matrix = [
  // Workbench layout: the session tab in the editor part, wide (card pinned) and narrow (popover).
  { layout: "workbench", scenario: "workbench-shell", width: 1600, panes: 1, mode: "wide" },
  { layout: "workbench", scenario: "workbench-shell", width: 1100, panes: 1, mode: "narrow" },
  // Buddy layout: the chat in the left group beside the previewer.
  { layout: "buddy", scenario: "buddy-mcp-strip", width: 1600, panes: 1, mode: "wide" },
  { layout: "buddy", scenario: "buddy-mcp-strip", width: 900, panes: 1, mode: "narrow" },
  // The bare panel: pinned, popover, two panes (each checked), and a narrow pane on the 1rem floor.
  { layout: "panel", scenario: "session-summary-card-wide", width: 1600, panes: 1, mode: "wide" },
  { layout: "panel", scenario: "session-summary-card-wide", width: 1200, panes: 1, mode: "wide" },
  { layout: "panel", scenario: "session-summary-card-narrow", width: 760, panes: 1, mode: "narrow" },
  { layout: "panel", scenario: "session-summary-card-multi", width: 2400, panes: 2, mode: "narrow" },
  // Several rounds, so the round rail is on screen and the column starts one rail in.
  { layout: "panel", scenario: "session-queued-messages", width: 1600, panes: 1, mode: "wide" },
] as const;

test.describe("the composer is as wide as the chat", () => {
  for (const { layout, scenario, width, panes, mode } of matrix) {
    test(`${layout}: ${scenario} at ${width}px, card open and closed`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await gotoScenario(page, scenario);
      await assertEveryPane(page, { panes, mode });
    });
  }

  test("the queue strip above the composer, and Send inside it, keep to the same edges", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await gotoScenario(page, "session-queued-messages");
    const panel = panels(page).first();
    const col = await column(panel);
    expectAligned("queue strip", await edgesOf(panel.getByRole("status", { name: /queued/i }).first(), "the queue strip"), col);
    // Send ends inside the card, at its right, rather than out at the pane's edge.
    const send = await edgesOf(panel.locator("[data-cadre-composer-root]").getByRole("button", { name: "Send message" }), "Send");
    expect(send.right).toBeLessThanOrEqual(col.right);
    expect(col.right - send.right, "Send sits at the card's right end").toBeLessThan(16);
  });

  test("the take-over layer covers the card and nothing wider", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await gotoScenario(page, "occupied-session");
    const panel = panels(page).first();
    const col = await column(panel);
    const layer = panel.getByRole("button", { name: /click to take over/ });
    await expect(layer).toBeVisible();
    expectAligned("take-over layer", await edgesOf(layer, "the take-over layer"), col);
    expectAligned("locked card", await inputBox(panel), col);
  });
});
