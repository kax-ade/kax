/**
 * Buddy mode on a narrow window (owner, 2026-10-23): the right panel stacks **above** the chat at
 * full width instead of splitting the app, and the task panel (the header's Summary popover) ends at
 * the app's right edge rather than hanging off its toggle. A wide window still splits side by side.
 */
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

async function groups(page: import("@playwright/test").Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll(".part.editor .editor-group-container")].map((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, chat: el.querySelector("[data-testid='summary-toggle']") !== null };
    }));
}

for (const width of [900, 1280]) {
  test(`at ${width}px the right panel stacks above the chat, full width`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "buddy-split");
    await expect.poll(async () => (await groups(page)).map((g) => g.chat)).toEqual([false, true]);
    const [top, bottom] = await groups(page);
    expect(top!.x).toBeCloseTo(bottom!.x, 0);
    expect(top!.w).toBeCloseTo(bottom!.w, 0);
    expect(top!.y).toBeLessThan(bottom!.y);
    if (width === 1280) await page.screenshot({ path: "screenshots/buddy-narrow-stack.png" });
  });
}

test("on a wide window the two still split side by side", async ({ page }) => {
  await page.setViewportSize({ width: 1900, height: 800 });
  await gotoScenario(page, "buddy-split");
  await expect.poll(async () => (await groups(page)).map((g) => g.chat)).toEqual([true, false]);
  const [left, right] = await groups(page);
  expect(left!.y).toBeCloseTo(right!.y, 0);
  expect(left!.x).toBeLessThan(right!.x);
});

for (const width of [1280, 1900]) {
  test(`at ${width}px the task panel ends at the app's right edge`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "buddy-split");
    const toggle = page.locator("button[data-testid='summary-toggle'][data-mode='narrow']").first();
    await toggle.click();
    const card = page.locator("[data-testid='summary-card'][data-mode='narrow']");
    await expect(card).toBeVisible();
    const box = (await card.boundingBox())!;
    const editor = (await page.locator(".part.editor").first().boundingBox())!;
    const appRight = editor.x + editor.width;
    expect(appRight - (box.x + box.width)).toBeGreaterThanOrEqual(0);
    expect(appRight - (box.x + box.width)).toBeLessThanOrEqual(16);
  });
}

// The Split Editor button opens the previewer where the right panel goes: above the chat when
// stacked, beside it otherwise - so its icon and the maximize button's name say which (owner, 2026-10-24).
for (const [width, stacked] of [[1280, true], [1900, false]] as const) {
  test(`at ${width}px the split and maximize buttons point ${stacked ? "up/down" : "left/right"}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "buddy-split");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const bar = page.locator(".monaco-workbench .part.editor .editor-actions");
    const [shown, hidden] = stacked ? ["split-vertical", "split-horizontal"] : ["split-horizontal", "split-vertical"];
    await expect.poll(() => bar.locator(`.codicon-${shown}`).count()).toBeGreaterThan(0);
    expect(await bar.locator(`.codicon-${hidden}`).count()).toBe(0);
    await expect(page.getByRole("button", { name: stacked ? /^Maximize Top Pane/ : /^Maximize Right Pane/ })).toHaveCount(1);
    if (stacked) await page.screenshot({ path: "screenshots/buddy-narrow-stack-icons.png" });
  });
}

// Codex review: VS Code re-sets the key when the split-direction setting changes; buddy mode's
// layout must win back over a setting that disagrees with it.
test("a split-direction setting changed mid-session does not flip the icon on a wide window", async ({ page }) => {
  await page.setViewportSize({ width: 1900, height: 800 });
  await gotoScenario(page, "buddy-split");
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
  await page.evaluate(() => window.__cadreWorkbench!.setSetting("workbench.editor.openSideBySideDirection", "down"));
  const bar = page.locator(".monaco-workbench .part.editor .editor-actions");
  await expect.poll(() => bar.locator(".codicon-split-horizontal").count()).toBeGreaterThan(0);
  expect(await bar.locator(".codicon-split-vertical").count()).toBe(0);
});

// "..." (More Actions) is the last button of every title bar, after Split and Maximize, in either
// arrangement and while a pane is maximized (owner, 2026-10-24).
for (const width of [1280, 1900]) {
  test(`at ${width}px "..." is the rightmost title-bar button, maximized or not`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "buddy-split");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const rightmost = () => page.evaluate(() =>
      [...document.querySelectorAll(".part.editor .editor-group-container")]
        .filter((group) => group.getBoundingClientRect().width > 0)
        .map((group) => {
          const buttons = [...group.querySelectorAll(".title .action-item a.codicon")]
            .filter((el) => el.getBoundingClientRect().width > 0 && !el.closest(".tabs-container"));
          buttons.sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x);
          return { count: buttons.length, last: buttons.at(-1)?.getAttribute("aria-label") ?? "" };
        }));
    // The reference pane carries all three: Split, Maximize and "...".
    await expect.poll(async () => (await rightmost()).some((group) => group.count >= 3)).toBe(true);
    for (const group of await rightmost()) expect(group.last).toMatch(/^More Actions/);
    await page.getByRole("button", { name: /^Maximize (Top|Right) Pane/ }).click();
    await expect(page.getByRole("button", { name: /^Unmaximize Group/ })).toHaveCount(1);
    for (const group of await rightmost()) expect(group.last).toMatch(/^More Actions/);
    if (width === 1280) await page.screenshot({ path: "screenshots/buddy-title-more-right.png" });
  });
}
