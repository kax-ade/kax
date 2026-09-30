/**
 * The chat's fixed measurement, and the card's gutter (#1063), in a real browser.
 *
 * jsdom lays nothing out, so these are the claims only Playwright can make: that the text column is
 * `--chat-measure` wide and centred, that it never exceeds it however wide the pane is, and - the
 * owner's complaint - that **toggling the Summary card moves no line of text**. The last one is
 * measured as both the transcript's width *and* its left offset, in all three modes, because a
 * change that kept the width and shifted the column would pass a width-only assertion while looking
 * exactly as wrong.
 */

import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

const viewport = "[data-transcript-viewport]";
const toggle = "[data-testid='summary-toggle']";
const card = "[data-testid='summary-card']";

/** The transcript's geometry: the text column's box, inside the pane. */
async function transcriptBox(page: import("@playwright/test").Page) {
  return (await page.locator(viewport).first().boundingBox())!;
}

/** The column's box: the scroll box's content box, which is what must not move (#1063). */
async function columnBox(page: import("@playwright/test").Page) {
  return (await page.locator(viewport).first().evaluate((node) => {
    const style = getComputedStyle(node);
    const box = node.getBoundingClientRect();
    return {
      x: box.left + Number.parseFloat(style.paddingLeft),
      width: box.width - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight),
    };
  }))!;
}

/** The first line's box: bounded by the column. */
async function firstLine(page: import("@playwright/test").Page) {
  return (await page.locator("[role='log'] p").first().boundingBox())!;
}

test.describe("the chat's measure", () => {
  test("is exactly the token wide, whatever the pane is", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await gotoScenario(page, "session-summary-card-wide");
    // Read the token rather than repeating 46rem: the test is about the column following it.
    const measure = await page.evaluate(() =>
      Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--chat-measure")),
    );
    const root = Number.parseFloat(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize));
    const expected = measure * root;
    expect(expected).toBeGreaterThan(600);

    // At the breakpoint's own width and up: the column is the measure, in every mode.
    for (const [scenario, width] of [
      ["session-summary-card-wide", 1600],
      ["session-summary-card-wide", 2400],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await gotoScenario(page, scenario);
      const column = await columnBox(page);
      expect(column.width).toBeCloseTo(expected, -1);
      // And every line the reader reads is inside it.
      const line = await firstLine(page);
      expect(line.x).toBeGreaterThanOrEqual(column.x - 1);
      expect(line.x + line.width).toBeLessThanOrEqual(column.x + column.width + 1);
    }
  });

  test("falls back to the pane's own width, less a floor margin, in a narrow pane", async ({ page }) => {
    await page.setViewportSize({ width: 700, height: 900 });
    await gotoScenario(page, "session-summary-card-narrow");
    const pane = await transcriptBox(page);
    const column = await columnBox(page);
    const measure = await page.evaluate(() => {
      const root = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      return Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--chat-measure")) * root;
    });
    /*
      **The premise is asserted, not assumed.** The three checks below only mean what they say when
      the pane really is narrower than the measure, and an earlier cut wrapped them in an `if` on
      exactly that - so a regression that made the pane wide would have skipped every geometry
      assertion and reported green. (Raised by an independent review.)
    */
    expect(
      pane.width,
      "this scenario must be narrower than the measure for the case to mean anything",
    ).toBeLessThan(measure + 32);
    // Narrower than the measure: the 1rem floor margin applies on both sides.
    expect(column.x - pane.x).toBeGreaterThanOrEqual(15);
    expect(pane.x + pane.width - (column.x + column.width)).toBeGreaterThanOrEqual(15);
    expect(column.width).toBeLessThanOrEqual(measure + 1);
  });

  /** The owner's ask, exactly: opening or closing the card must not move the text. */
  for (const [scenario, width] of [
    ["session-summary-card-wide", 1440],
    ["session-summary-card-narrow", 1280],
    ["session-summary-card-multi", 2400],
  ] as const) {
    test(`toggling the card leaves the transcript's width and left offset alone in ${scenario}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await gotoScenario(page, scenario);
      const before = await columnBox(page);
      const paneBefore = await transcriptBox(page);

      /** Flip the card, then assert the column and the pane are both where they were. */
      const assertUnmoved = async (what: string): Promise<void> => {
        const after = await columnBox(page);
        const paneAfter = await transcriptBox(page);
        expect(after.width, `${what}: the column's width`).toBeCloseTo(before.width, 0);
        expect(after.x, `${what}: the column's left offset`).toBeCloseTo(before.x, 0);
        // The pane must not have moved either, or a transcript that stayed put inside a pane that
        // shifted would pass the two assertions above for the wrong reason.
        expect(paneAfter.width, `${what}: the pane's width`).toBeCloseTo(paneBefore.width, 0);
        expect(paneAfter.x, `${what}: the pane's left offset`).toBeCloseTo(paneBefore.x, 0);
      };

      /*
        **Both directions**, which is what the case is named for and what an earlier cut only half
        did: it flipped the card once and stopped, so a defect that moved the text on *close* (or on
        open) alone could pass. (Raised by an independent review.)
      */
      const visible = () => page.locator(card).count();
      const open = async (): Promise<void> => {
        if ((await visible()) === 0) {
          await page.locator(toggle).first().click();
          await expect(page.locator(card).first()).toBeVisible();
        }
      };
      const close = async (): Promise<void> => {
        if ((await visible()) > 0) {
          await page.locator("[data-testid='summary-close']").first().click();
          await expect(page.locator(card)).toHaveCount(0);
        }
      };

      // From wherever it starts: flip, assert, flip back, assert.
      const startedOpen = (await visible()) > 0;
      if (startedOpen) await close();
      else await open();
      await assertUnmoved(startedOpen ? "after closing" : "after opening");
      if (startedOpen) await open();
      else await close();
      await assertUnmoved(startedOpen ? "after reopening" : "after closing");
    });
  }
});
