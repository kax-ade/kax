/**
 * #985: a session named with a whole pasted prompt must not make its editor tab wider than
 * `--tab-max-width`.
 *
 * Its own small file because CI shards `e2e/` by file. Layout is the whole claim, so jsdom cannot
 * make it: VS Code's `sizing-fit` tab is `min-width: fit-content`, and only a real layout engine
 * shows whether the cap beat it.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

const TITLE_START = "Fix the transport race where the relay reconnect drops the first frame";
/** The scenario's `LONG_SESSION_TITLE`, rebuilt here so the accessible name can be compared whole. */
const FULL_TITLE = (
  "Fix the transport race where the relay reconnect drops the first frame after a resume, "
  + "and while you are there audit every other place the socket can be replaced underneath a pending request. "
).repeat(10).slice(0, 2000);
const tabs = (page: Page) => page.locator(".tabs-container > .tab");
const longTab = (page: Page) => tabs(page).filter({ hasText: TITLE_START });

/** The token, resolved to pixels by the page itself so a change of value does not break the test. */
async function tabMaxWidth(page: Page): Promise<number> {
  return page.evaluate(() => {
    const probe = document.createElement("div");
    // The fallback matters: an undefined variable would leave `width` at auto, which measures the
    // whole body and passes any lower bound.
    probe.style.width = "var(--tab-max-width, 0px)";
    document.body.append(probe);
    const width = probe.getBoundingClientRect().width;
    probe.remove();
    return width;
  });
}

test("a pasted-prompt session title (1,920 characters) is capped at the tab maximum width, with an ellipsis", async ({ page }) => {
  await gotoScenario(page, "workbench-long-tab-title");
  await expect(tabs(page)).toHaveCount(3);

  const max = await tabMaxWidth(page);
  // A token that failed to resolve measures 0, which every tab would "fit".
  expect(max).toBeGreaterThan(100);
  const box = await longTab(page).boundingBox();
  expect(box).not.toBeNull();
  // Before the fix this tab measured well over 10,000px.
  expect(box!.width).toBeLessThanOrEqual(max + 0.5);

  // The label is genuinely clipped rather than overflowing the capped box, and it clips with an
  // ellipsis (`.monaco-icon-label-container` is the element that carries `text-overflow`).
  const label = longTab(page).locator(".monaco-icon-label-container");
  expect(await label.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await label.evaluate((el) => getComputedStyle(el).textOverflow)).toBe("ellipsis");

  // The other two tabs are in the strip, not pushed out of it.
  const strip = await page.locator(".tabs-container").boundingBox();
  for (const name of ["session-second", "sample.ts"]) {
    const other = await tabs(page).filter({ hasText: name }).boundingBox();
    expect(other).not.toBeNull();
    expect(other!.x + other!.width).toBeLessThanOrEqual(strip!.x + strip!.width + 1);
  }

  // Screen readers still get the whole title: only the box is cut, not the text.
  expect(FULL_TITLE.length).toBeGreaterThan(1900);
  expect(await longTab(page).getAttribute("aria-label")).toContain(FULL_TITLE.trim());
});

test("the long tab's close button stays inside the tab and closes it", async ({ page }) => {
  await gotoScenario(page, "workbench-long-tab-title");
  const tab = longTab(page);
  await tab.hover();
  const close = tab.locator(".tab-actions .codicon-close, .tab-actions [aria-label^='Close']").first();
  await expect(close).toBeVisible();
  const tabBox = await tab.boundingBox();
  const closeBox = await close.boundingBox();
  expect(closeBox!.x).toBeGreaterThanOrEqual(tabBox!.x);
  expect(closeBox!.x + closeBox!.width).toBeLessThanOrEqual(tabBox!.x + tabBox!.width + 0.5);

  await close.click();
  await expect(tabs(page)).toHaveCount(2);
  await expect(longTab(page)).toHaveCount(0);
});

test("with too little room the capped tabs still overflow into a scrolling strip", async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 800 });
  await gotoScenario(page, "workbench-long-tab-title");
  await expect(tabs(page)).toHaveCount(3);
  // The strip really does overflow here, so this is VS Code's overflow path and not a strip wide
  // enough for three capped tabs.
  const strip = page.locator(".tabs-container");
  expect(await strip.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);

  const max = await tabMaxWidth(page);
  const box = await longTab(page).boundingBox();
  expect(box!.width).toBeLessThanOrEqual(max + 0.5);
  // The active tab is the file; VS Code still reveals it at the end of an overflowing strip.
  const active = tabs(page).filter({ hasText: "sample.ts" });
  await expect(active).toHaveClass(/\bactive\b/);
  await expect(active).toBeInViewport();
});

test("the opened-editors list shows every tab, the long one included, inside the window", async ({ page }) => {
  await gotoScenario(page, "workbench-long-tab-title");
  await expect(tabs(page)).toHaveCount(3);
  await page.locator(".title .editor-actions [aria-label='More Actions...']").click();
  // VS Code's context menu acts on keyboard selection reliably; a synthetic click can land before
  // the menu is armed and leave it open.
  await page.getByRole("menuitem", { name: /Show Opened Editors/ }).hover();
  await page.keyboard.press("Enter");

  const picker = page.locator(".quick-input-widget");
  await expect(picker).toBeVisible();
  const rows = picker.locator(".monaco-list-row");
  await expect(rows).toHaveCount(3);
  const row = rows.filter({ hasText: TITLE_START });
  await expect(row).toHaveCount(1);

  const viewport = page.viewportSize()!;
  const pickerBox = await picker.boundingBox();
  const rowBox = await row.boundingBox();
  expect(pickerBox!.x + pickerBox!.width).toBeLessThanOrEqual(viewport.width);
  expect(rowBox!.x + rowBox!.width).toBeLessThanOrEqual(pickerBox!.x + pickerBox!.width + 0.5);

  // Choosing it still opens the session.
  await row.click();
  await expect(longTab(page)).toHaveClass(/\bactive\b/);
});
