import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * Tool inputs wrap; CLI output and diffs keep long code lines in a thin horizontal scroll region.
 *
 * The owner's reference is Codex's desktop app, which cuts a long output line at the card's edge and
 * hangs a horizontal scrollbar under it. Inputs remain wrapped; output is intentionally unwrapped.
 */
for (const scenario of ["tool-rows", "tool-rows-narrow"]) {
  test(`${scenario}: wrapped tool cards stay within the chat width`, async ({ page }) => {
    await gotoScenario(page, scenario);
    const measured = await page.evaluate(() => {
      const overflow = (selector: string) =>
        [...document.querySelectorAll<HTMLElement>(selector)].map((el) => ({
          element: `${selector}:${el.closest("[data-tool-call]")?.getAttribute("data-tool-call") ?? ""}`,
          scroll: el.scrollWidth,
          client: el.clientWidth,
        }));
    const outputs = [...document.querySelectorAll<HTMLElement>("[data-tool-output]")];
      const longest = Math.max(0, ...outputs.flatMap((el) => (el.textContent ?? "").split("\n").map((line) => line.length)));
      return {
        longest,
        outputs: overflow("[data-tool-output]:not([data-cli-output])"),
        cards: overflow("[data-tool-card]"),
        rows: overflow("[data-tool-call]"),
        viewport: overflow("[data-transcript-viewport]"),
      };
    });
    // The fixture really does carry the line this is about, or the rest proves nothing.
    expect(measured.longest).toBeGreaterThan(500);
    for (const group of [measured.cards, measured.rows, measured.viewport]) {
      for (const box of group) expect(box.scroll, box.element).toBeLessThanOrEqual(box.client);
    }
    const cli = page.locator('[data-tool-call="exec_command"] [data-cli-output]');
    await expect(cli).toHaveCSS("white-space", "pre");
    await expect(cli).toHaveCSS("scrollbar-width", "thin");
  });
}

test("long CLI output stays compact and does not need a Show full output button", async ({ page }) => {
  await gotoScenario(page, "tool-rows");
  const output = page.locator('[data-tool-call="exec_command"] [data-tool-output]');
  const capped = await output.evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight, y: getComputedStyle(el).overflowY }));
  expect(capped.scroll).toBeGreaterThan(capped.client);
  expect(capped.client).toBeLessThanOrEqual(160);
  expect(capped.y).toBe("auto");
  await expect(output).toHaveAttribute("tabindex", "0");
  expect(await output.evaluate((el) => el.scrollWidth)).toBeGreaterThan(await output.evaluate((el) => el.clientWidth));
  await expect(page.locator('[data-tool-call="exec_command"] [data-tool-result] [data-tool-output-toggle]')).toHaveCount(0);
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

test("a tool card animates in both directions and unmounts after closing", async ({ page }) => {
  await gotoScenario(page, "tool-rows");
  const row = page.locator('[data-tool-call="Read"]');
  const header = row.locator("button[data-tool-toggle]");
  const body = row.locator("[data-disclosure-body]");
  const frames = () => header.evaluate(async (button) => {
    (button as HTMLButtonElement).click();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    return button.closest("[data-tool-call]")?.querySelector("[data-disclosure-body]")?.getAnimations()
      .flatMap((animation) => (animation.effect as KeyframeEffect).getKeyframes().map((frame) => frame.height));
  });
  const opening = await frames();
  expect(opening?.[0]).toBe("0px");
  expect(parseFloat(String(opening?.[1]))).toBeGreaterThan(0);
  await expect.poll(() => body.evaluate((el) => el.getAnimations().length)).toBe(0);
  const closing = await frames();
  expect(parseFloat(String(closing?.[0]))).toBeGreaterThan(0);
  expect(closing?.[1]).toBe("0px");
  await expect(body).toHaveCount(0);

  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await frames()).toEqual([]);
  await expect(body).toBeVisible();
});

test("an in-flight call spins and a failed one says its exit code", async ({ page }) => {
  await gotoScenario(page, "tool-rows");
  await expect(page.locator('[data-tool-state="running"] [data-tool-spinner]')).toBeVisible();
  await expect(page.locator('[data-tool-call="PowerShell"] [data-tool-failed]')).toHaveText("Exit code 1");
});
