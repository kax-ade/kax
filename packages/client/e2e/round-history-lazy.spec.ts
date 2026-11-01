import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

declare global {
  interface Window { __cadreRoundReads?: { roundId?: string; cursor?: string }[] }
}

for (const width of [390, 1100, 1600]) {
  test(`history loading preserves the chat and composer width at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "session-rounds-lazy", { query: { deferHistory: "1" } });
    // The index has not arrived; the pane already shows what the replay delivered rather than a
    // loading screen, so its own rail has the live rounds and not the indexed forty.
    await expect(page.getByText("/repo/large.txt").first()).toBeVisible();
    expect(await page.locator("[data-round-dot]").count()).toBeLessThan(40);
    const geometry = () => page.evaluate(() => {
      const box = (selector: string) => {
        const rect = document.querySelector(selector)!.getBoundingClientRect();
        return { x: rect.x, width: rect.width };
      };
      return {
        viewport: box("[data-transcript-viewport]"),
        composer: box(".cadre-composer-card"),
      };
    });
    const loading = await geometry();
    await page.evaluate(() => window.__cadreLoadRoundIndex!());
    await expect(page.locator("[data-round-dot]")).toHaveCount(40);
    const loaded = await geometry();
    for (const part of ["viewport", "composer"] as const) {
      expect(loaded[part].x).toBeCloseTo(loading[part].x, 1);
      expect(loaded[part].width).toBeCloseTo(loading[part].width, 1);
    }
    if (width === 1100) await page.screenshot({ path: "screenshots/history-rail-stable-width.png" });
  });
}

test("all dots load from the index, with no detail requests and folded conversations", async ({ page }) => {
  await gotoScenario(page, "session-rounds-lazy");
  await expect(page.locator("[data-round-dot]")).toHaveCount(40);
  await expect(page.locator("[data-round]")).toHaveCount(12);
  expect(await page.evaluate(() => window.__cadreRoundReads?.filter((read) => read.roundId !== undefined))).toEqual([]);
  await expect(page.locator("[data-round-header] > button[aria-expanded=true]")).toHaveCount(0);
  await expect(page.locator("[data-round-header] > button[aria-expanded=false]")).toHaveCount(12);
  await expect(page.getByText("Final answer 40", { exact: false }).first()).toBeVisible();
  await page.screenshot({ path: "screenshots/session-rounds-lazy.png" });
});

test("the first dot mounts a bounded group and expansion fetches only that round", async ({ page }) => {
  await gotoScenario(page, "session-rounds-lazy");
  await expect(page.locator("[data-round-dot]")).toHaveCount(40);
  // Focus first: it slides an off-screen dot into the rail, as a keyboard user's Tab does.
  await page.locator("[data-round-dot]").first().focus();
  await page.locator("[data-round-dot]").first().click();
  const round = page.locator('[data-round="indexed-0"]');
  await expect(round).toBeVisible();
  await expect(page.locator("[data-round]")).toHaveCount(12);
  const header = round.locator("[data-round-header] > button[aria-expanded]");
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await expect(round.getByRole("heading", { name: "Session summary" })).toBeVisible();
  await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => page.evaluate(() => window.__cadreRoundReads?.filter((read) => read.roundId !== undefined))).toEqual([{ roundId: "indexed-0" }]);
  await expect(round.getByRole("button", { name: "Load earlier work" })).toBeVisible();
  await round.getByRole("button", { name: "Load earlier work" }).click();
  await expect.poll(() => page.evaluate(() => window.__cadreRoundReads?.filter((read) => read.roundId !== undefined))).toEqual([{ roundId: "indexed-0" }, { roundId: "indexed-0", cursor: "older" }]);
  await expect(round.getByRole("button", { name: "Load earlier work" })).toHaveCount(0);
  await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await expect(round.getByText("Final answer 1", { exact: false }).first()).toBeVisible();
  await page.screenshot({ path: "screenshots/session-rounds-lazy-expanded.png" });
});

test("retargeted round elements continue to participate in the dot scroll spy", async ({ page }) => {
  await gotoScenario(page, "session-rounds-lazy");
  await expect(page.locator("[data-round-dot]")).toHaveCount(40);
  // Focus first: it slides an off-screen dot into the rail, as a keyboard user's Tab does.
  await page.locator("[data-round-dot]").first().focus();
  await page.locator("[data-round-dot]").first().click();
  await expect(page.locator('[data-round-dot-active=""][data-round-dot="indexed-0"]')).toBeVisible();
  // Focus first: it slides an off-screen dot into the rail, as a keyboard user's Tab does.
  await page.locator('[data-round-dot="indexed-4"]').focus();
  await page.locator('[data-round-dot="indexed-4"]').click();
  await expect(page.locator('[data-round-dot-active=""][data-round-dot="indexed-4"]')).toBeVisible();
  // Focus first: it slides an off-screen dot into the rail, as a keyboard user's Tab does.
  await page.locator('[data-round-dot="indexed-39"]').focus();
  await page.locator('[data-round-dot="indexed-39"]').click();
  await expect(page.locator('[data-round="indexed-39"]')).toBeVisible();
  await expect(page.locator('[data-round-dot-active=""][data-round-dot="indexed-39"]')).toBeVisible();
});
