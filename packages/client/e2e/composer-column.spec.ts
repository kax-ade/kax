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

import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/** A pixel of rounding either way, and nothing that could hide a real inset (the old one was 8px). */
const TOLERANCE = 1.5;

interface Edges {
  left: number;
  right: number;
}

async function edges(page: Page, selector: string): Promise<Edges> {
  const box = await page.locator(selector).first().boundingBox();
  expect(box, `${selector} has a layout box`).not.toBeNull();
  return { left: box!.x, right: box!.x + box!.width };
}

/**
 * The text column: the transcript's first row.
 *
 * A round is a direct child of the scroll box and `max-w-chat`, so the box the reader's text is
 * drawn in *is* the column - already clear of the round rail, which is the scroll box's sibling.
 * Measuring the row rather than the scroll box's padding is what makes the rail's offset part of the
 * measurement instead of something this spec has to know about.
 */
const column = (page: Page) => edges(page, "[data-transcript-viewport] > *");
/** The input box: the composer's card, which holds the chips, the field and the Send row. */
const inputBox = (page: Page) => edges(page, "[data-cadre-composer-root] .cadre-composer-card");

function expectAligned(what: string, box: Edges, col: Edges): void {
  expect(Math.abs(box.left - col.left), `${what}: left edge ${box.left} vs column ${col.left}`).toBeLessThanOrEqual(TOLERANCE);
  expect(Math.abs(box.right - col.right), `${what}: right edge ${box.right} vs column ${col.right}`).toBeLessThanOrEqual(TOLERANCE);
}

/** Put the Summary card in the given state, whichever mode (pinned or popover) the pane is in. */
async function setCard(page: Page, open: boolean): Promise<void> {
  const card = page.locator("[data-testid='summary-card']");
  const shown = (await card.count()) > 0;
  if (shown === open) return;
  if (open) {
    await page.locator("[data-testid='summary-toggle']").first().click();
    await expect(card.first()).toBeVisible();
  } else {
    await page.locator("[data-testid='summary-close']").first().click();
    await expect(card).toHaveCount(0);
  }
}

const matrix = [
  // Workbench layout: the session tab in the editor part, wide (card pinned) and narrow (popover).
  { layout: "workbench", scenario: "workbench-shell", width: 1600 },
  { layout: "workbench", scenario: "workbench-shell", width: 1100 },
  // Buddy layout: the chat in the left group beside the previewer.
  { layout: "buddy", scenario: "buddy-mcp-strip", width: 1600 },
  { layout: "buddy", scenario: "buddy-mcp-strip", width: 900 },
  // The bare panel: pinned, popover, two panes, and a narrow pane on the 1rem floor.
  { layout: "panel", scenario: "session-summary-card-wide", width: 1600 },
  { layout: "panel", scenario: "session-summary-card-wide", width: 1200 },
  { layout: "panel", scenario: "session-summary-card-narrow", width: 760 },
  { layout: "panel", scenario: "session-summary-card-multi", width: 2400 },
  // Several rounds, so the round rail is on screen and the column starts one rail in.
  { layout: "panel", scenario: "session-queued-messages", width: 1600 },
] as const;

test.describe("the composer is as wide as the chat", () => {
  for (const { layout, scenario, width } of matrix) {
    test(`${layout}: ${scenario} at ${width}px, card open and closed`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await gotoScenario(page, scenario);
      for (const open of [true, false]) {
        await setCard(page, open);
        const col = await column(page);
        expect(col.right - col.left, "the column has a width").toBeGreaterThan(200);
        expectAligned(`card ${open ? "open" : "closed"}`, await inputBox(page), col);
      }
    });
  }

  test("the queue strip above the composer, and Send inside it, keep to the same edges", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await gotoScenario(page, "session-queued-messages");
    const col = await column(page);
    expectAligned("queue strip", await edges(page, "[role='status'][aria-label*='queued' i]"), col);
    // Send ends inside the card, at its right, rather than out at the pane's edge.
    const send = await edges(page, "[data-cadre-composer-root] button[aria-label='Send message']");
    expect(send.right).toBeLessThanOrEqual(col.right);
    expect(col.right - send.right, "Send sits at the card's right end").toBeLessThan(16);
  });

  test("the take-over layer covers the card and nothing wider", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await gotoScenario(page, "occupied-session");
    const col = await column(page);
    const layer = page.getByRole("button", { name: /click to take over/ });
    await expect(layer).toBeVisible();
    const box = (await layer.boundingBox())!;
    expectAligned("take-over layer", { left: box.x, right: box.x + box.width }, col);
    expectAligned("locked card", await inputBox(page), col);
  });
});
