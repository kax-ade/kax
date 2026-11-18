import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * Tool rows wrap; nothing in them scrolls sideways (#1029).
 *
 * The owner's reference is Codex's desktop app, which cuts a long output line at the card's edge and
 * hangs a horizontal scrollbar under it. Ours has to wrap. jsdom has no layout, so the unit tests can
 * only check the class names; this measures the boxes: every output block, every card and the
 * transcript itself must have `scrollWidth <= clientWidth` with a line of more than 500 characters on
 * screen.
 */
for (const scenario of ["tool-rows", "tool-rows-narrow"]) {
  test(`${scenario}: a 500-character output line wraps without horizontal overflow`, async ({ page }) => {
    await gotoScenario(page, scenario);
    const measured = await page.evaluate(() => {
      const overflow = (selector: string) =>
        [...document.querySelectorAll<HTMLElement>(selector)].map((el) => ({
          scroll: el.scrollWidth,
          client: el.clientWidth,
        }));
      const outputs = [...document.querySelectorAll<HTMLElement>("[data-tool-output]")];
      const longest = Math.max(0, ...outputs.flatMap((el) => (el.textContent ?? "").split("\n").map((line) => line.length)));
      return {
        longest,
        outputs: overflow("[data-tool-output]"),
        cards: overflow("[data-tool-card]"),
        rows: overflow("[data-tool-call]"),
        viewport: overflow("[data-transcript-viewport]"),
      };
    });
    // The fixture really does carry the line this is about, or the rest proves nothing.
    expect(measured.longest).toBeGreaterThan(500);
    expect(measured.outputs.length).toBeGreaterThan(0);
    for (const group of [measured.outputs, measured.cards, measured.rows, measured.viewport]) {
      for (const box of group) expect(box.scroll).toBeLessThanOrEqual(box.client);
    }
  });
}

test("a long output is folded without a scroll of its own, and unfolds on request", async ({ page }) => {
  await gotoScenario(page, "tool-rows");
  const output = page.locator('[data-tool-call="exec_command"] [data-tool-output]');
  const capped = await output.evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight, y: getComputedStyle(el).overflowY }));
  expect(capped.scroll).toBeGreaterThan(capped.client);
  // Clipped, not scrolled (#1064): a `hidden` box is not something the wheel can move.
  expect(capped.y).toBe("hidden");
  await page.locator('[data-tool-call="exec_command"] [data-tool-output-toggle]').click();
  const lifted = await output.evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight }));
  expect(lifted.scroll).toBeLessThanOrEqual(lifted.client);
});

test("a tool row toggles from the keyboard", async ({ page }) => {
  await gotoScenario(page, "tool-rows");
  const header = page.locator('[data-tool-call="Read"] button[data-tool-toggle]');
  await expect(header).toHaveAttribute("data-tool-toggle", "false");
  await header.focus();
  await page.keyboard.press("Enter");
  await expect(header).toHaveAttribute("data-tool-toggle", "true");
  await expect(page.locator('[data-tool-call="Read"] [data-tool-card]')).toBeVisible();
  await page.keyboard.press("Space");
  await expect(header).toHaveAttribute("data-tool-toggle", "false");
});

test("an in-flight call spins and a failed one says its exit code", async ({ page }) => {
  await gotoScenario(page, "tool-rows");
  await expect(page.locator('[data-tool-state="running"] [data-tool-spinner]')).toBeVisible();
  await expect(page.locator('[data-tool-call="PowerShell"] [data-tool-failed]')).toHaveText("Exit code 1");
});
