/**
 * There is always somewhere to drag the window by (frameless design, 2026-10-27, §3, §5).
 *
 * Measured as a hit test, not as a width: a 56px spacer covered by something else is not a drag
 * area, so the point at the spacer's centre has to *be* the spacer.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

async function spacersHit(page: Page): Promise<{ width: number; hit: boolean }[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-drag-spacer]")]
      .map((el) => ({ el, rect: el.getBoundingClientRect() }))
      .filter(({ rect }) => rect.width > 0 && rect.height > 0)
      .map(({ el, rect }) => ({
        width: rect.width,
        hit: document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === el,
      })));
}

test("every top strip carries a drag spacer of at least 56px that nothing covers", async ({ page }) => {
  await gotoScenario(page, "workbench-shell", { query: { windowChrome: "right" } });
  const spacers = await spacersHit(page);
  expect(spacers.length).toBeGreaterThan(0);
  for (const spacer of spacers) {
    expect(spacer.width).toBeGreaterThanOrEqual(56);
    expect(spacer.hit).toBe(true);
  }
});

test("a crowded tab strip keeps its spacer: tabs scroll instead", async ({ page }) => {
  // Narrower than the desktop window may go, with the chat list open, so the one group's strip has
  // to fit two tabs, its actions, the window controls and the spacer into about 300px. Something has
  // to give - and it must not be the spacer.
  await page.setViewportSize({ width: 700, height: 700 });
  await gotoScenario(page, "workbench-shell", { query: { windowChrome: "right" } });
  // Polled: the workbench lays the strips out over a few frames after the page reports ready.
  await expect.poll(() => page.evaluate(() => {
    // The group hosting the window controls is the one with least room to spare.
    const strip = document.querySelector<HTMLElement>(".cadre-strip-controls")?.parentElement;
    const tabs = strip?.querySelector<HTMLElement>(".tabs-container");
    return tabs !== undefined && tabs !== null && tabs.scrollWidth > tabs.clientWidth;
  }), { message: "the strip is not crowded, so this case proves nothing" }).toBe(true);
  for (const spacer of await spacersHit(page)) {
    expect(spacer.width).toBeGreaterThanOrEqual(56);
    expect(spacer.hit).toBe(true);
  }
});

test("a long buddy title truncates and the header keeps its drag gap", async ({ page }) => {
  await gotoScenario(page, "buddy-long-title", { query: { windowChrome: "right" } });
  const header = page.locator(".cadre-session-titlebar [data-drag-spacer]");
  await expect(header).toHaveCount(1);
  const [spacer] = (await spacersHit(page)).filter((s) => s.width > 0);
  expect(spacer).toBeDefined();
  const sized = await header.boundingBox();
  expect(sized!.width).toBeGreaterThanOrEqual(56);
  const hit = await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>(".cadre-session-titlebar [data-drag-spacer]")!;
    const r = el.getBoundingClientRect();
    return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el;
  });
  expect(hit).toBe(true);
});

test("a short buddy title is as wide as its text, not as wide as the row", async ({ page }) => {
  await gotoScenario(page, "buddy-session-only", { query: { windowChrome: "right" } });
  const title = await page.locator(".cadre-session-titlebar [data-session-title]").boundingBox();
  const row = await page.locator(".cadre-session-titlebar").boundingBox();
  expect(title!.width).toBeLessThan(row!.width / 2);
});

test("the title's hover box hugs the name: the same padding either side, nothing extra", async ({ page }) => {
  await gotoScenario(page, "buddy-session-only", { query: { windowChrome: "right" } });
  const fit = async () => page.getByLabel("session name").evaluate((input) => {
    const copy = input.parentElement!.firstElementChild!;
    const range = document.createRange();
    range.selectNodeContents(copy);
    const style = getComputedStyle(input);
    return {
      box: input.getBoundingClientRect().width,
      text: range.getBoundingClientRect().width,
      padding: parseFloat(style.paddingLeft) + parseFloat(style.paddingRight),
      sameFont: style.font === getComputedStyle(copy).font,
    };
  });
  // The sizing copy is set exactly like the field (VS Code resizes inputs inside the workbench).
  const named = await fit();
  expect(named.sameFont).toBe(true);
  expect(Math.abs(named.box - (named.text + named.padding))).toBeLessThanOrEqual(1);
  // A one-letter name too: the field adds no width of its own under the copy's.
  const input = page.getByLabel("session name");
  await input.fill("i");
  const short = await fit();
  expect(Math.abs(short.box - (short.text + short.padding))).toBeLessThanOrEqual(1);
});

test("the short title is also content-sized in a browser, where nothing drags", async ({ page }) => {
  await gotoScenario(page, "buddy-session-only");
  const title = await page.locator(".cadre-session-titlebar [data-session-title]").boundingBox();
  const row = await page.locator(".cadre-session-titlebar").boundingBox();
  expect(title!.width).toBeLessThan(row!.width / 2);
  await expect(page.locator("[data-drag-spacer]")).toHaveCount(0);
});
