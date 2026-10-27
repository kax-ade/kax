/**
 * Where the frameless window's controls land (frameless design, 2026-10-27, §4).
 *
 * The scenario harness has no host window, so `?windowChrome=` puts a layout on screen through the
 * same store a real window fills (`platform/windowChrome.ts`); everything downstream - which group
 * hosts, what the strips reserve, where the toggle goes - is the production path.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

type Box = { x: number; y: number; width: number; height: number };

async function box(page: Page, selector: string): Promise<Box> {
  const found = await page.locator(selector).first().boundingBox();
  if (!found) throw new Error(`${selector} has no box`);
  return found;
}

/** The top-right editor group's strip: largest right edge, then smallest top. */
async function topRightStrip(page: Page): Promise<Box> {
  return page.evaluate(() => {
    const groups = [...document.querySelectorAll(".part.editor .editor-group-container")]
      .map((el) => el.getBoundingClientRect())
      .filter((r) => r.width > 0);
    const top = Math.min(...groups.map((r) => r.top));
    const row = groups.filter((r) => Math.abs(r.top - top) <= 1);
    const right = row.reduce((best, r) => (r.right > best.right ? r : best));
    return { x: right.x, y: right.y, width: right.width, height: 40 };
  });
}

for (const [scenario, width] of [
  ["workbench-shell", 1280],
  ["buddy-split", 1900],
  ["buddy-split", 1280],
  ["buddy-session-only", 1280],
] as const) {
  test(`right controls sit at the top-right group's strip end: ${scenario} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, scenario, { query: { windowChrome: "right" } });
    const controls = page.locator("[data-window-controls=right]");
    await expect(controls).toHaveCount(1);
    await expect(controls.locator("[data-window-button]")).toHaveCount(3);
    const order = await controls.locator("[data-window-button]").evaluateAll((els) => els.map((e) => e.getAttribute("data-window-button")));
    expect(order).toEqual(["minimize", "maximize", "close"]);

    const strip = await topRightStrip(page);
    const placed = await box(page, "[data-window-controls=right]");
    expect(Math.abs(placed.x + placed.width - (strip.x + strip.width))).toBeLessThanOrEqual(1);
    expect(Math.abs(placed.y - strip.y)).toBeLessThanOrEqual(1);
    expect(placed.height).toBe(40);

    // Nothing in the strip is under the buttons: the reserved box is exactly as wide as they are.
    const reserved = await box(page, ".cadre-strip-controls");
    expect(Math.abs(reserved.width - placed.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(reserved.x - placed.x)).toBeLessThanOrEqual(1);
  });
}

test("maximized, close is the window's top-right pixel", async ({ page }) => {
  await gotoScenario(page, "workbench-shell", { query: { windowChrome: "right", windowMaximized: "1" } });
  const close = await box(page, "[data-window-button=close]");
  const viewport = page.viewportSize()!;
  expect(close.y).toBeLessThanOrEqual(0.5);
  expect(Math.abs(close.x + close.width - viewport.width)).toBeLessThanOrEqual(0.5);
  const hit = await page.evaluate(({ x }) => document.elementFromPoint(x, 0)?.closest("[data-window-button]")?.getAttribute("data-window-button"), { x: viewport.width - 1 });
  expect(hit).toBe("close");
  // And the maximize button offers to restore.
  await expect(page.getByRole("button", { name: "Restore" })).toBeVisible();
});

test("a workspace page keeps the controls and makes room for them", async ({ page }) => {
  await gotoScenario(page, "workbench-shell", { query: { windowChrome: "right" } });
  await page.getByRole("button", { name: "Search", exact: true }).first().click();
  const header = page.locator("[data-page-header]");
  await expect(header).toBeVisible();
  const controls = await box(page, "[data-window-controls=right]");
  // The buttons are drawn above the page...
  const onTop = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("[data-window-button]") !== null, {
    x: controls.x + controls.width - 10,
    y: controls.y + 20,
  });
  expect(onTop).toBe(true);
  // ...and the page's own close button is left of them, not under them.
  const close = await box(page, "[data-testid=workspace-page-close]");
  expect(close.x + close.width).toBeLessThanOrEqual(controls.x + 1);
});

test("in a browser nothing is drawn and nothing is reserved", async ({ page }) => {
  await gotoScenario(page, "workbench-shell");
  await expect(page.locator("[data-window-controls]")).toHaveCount(0);
  await expect(page.locator("[data-drag-spacer]")).toHaveCount(0);
  await expect(page.locator(".cadre-strip-spacer, .cadre-strip-controls")).toHaveCount(0);
  await expect(page.locator("[data-sidebar-head]")).toHaveCount(0);
});

test.describe("left controls follow the chat list", () => {
  test("list shown: the sidebar's head row holds them, above the machine selector", async ({ page }) => {
    await gotoScenario(page, "workbench-shell", { query: { windowChrome: "left" } });
    const head = await box(page, "[data-sidebar-head]");
    const controls = await box(page, "[data-sidebar-head] [data-window-controls=left]");
    expect(controls.x).toBeGreaterThanOrEqual(head.x);
    const toggle = await box(page, "[data-session-sidebar-toggle=sidebar]");
    expect(toggle.y).toBeGreaterThanOrEqual(head.y + head.height - 1);
    await expect(page.locator("[data-chrome-layer=left]")).toHaveCount(0);
  });

  test("list hidden: the editor's left layer holds them, then the toggle, then the first tab", async ({ page }) => {
    await gotoScenario(page, "workbench-session-sidebar-hidden", { query: { windowChrome: "left" } });
    const layer = await box(page, "[data-chrome-layer=left]");
    const controls = await box(page, "[data-chrome-layer=left] [data-window-controls=left]");
    const toggle = await box(page, "[data-session-sidebar-toggle=strip]");
    expect(controls.x).toBeLessThan(toggle.x);
    const firstTab = await box(page, ".part.editor .tabs-container > .tab");
    expect(firstTab.x).toBeGreaterThanOrEqual(layer.x + layer.width - 1);
    // Hidden with the column it heads, so the controls are drawn once.
    await expect(page.locator("[data-sidebar-head]")).toBeHidden();
  });

  test("macOS keeps room for its own lights and draws nothing", async ({ page }) => {
    await gotoScenario(page, "workbench-session-sidebar-hidden", { query: { windowChrome: "mac" } });
    await expect(page.locator("[data-window-controls]")).toHaveCount(0);
    const lights = await box(page, "[data-chrome-layer=left] [data-traffic-lights]");
    expect(lights.width).toBe(78);
  });

  test("a left-and-right layout splits the buttons", async ({ page }) => {
    await gotoScenario(page, "workbench-shell", { query: { windowChrome: "both" } });
    await expect(page.locator("[data-sidebar-head] [data-window-button]")).toHaveCount(1);
    await expect(page.locator("[data-window-controls=right] [data-window-button]")).toHaveCount(2);
  });
});
