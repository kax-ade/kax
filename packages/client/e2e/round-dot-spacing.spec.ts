import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { expectVisibleRoundDots, roundVisibility } from "./_round-visibility.js";

/*
  A long rail does not scroll (owner, 2026-10-23): it slides so the selected dot is in the middle,
  and the first and last few dots stay at their ends rather than being centred.
*/
test.describe("a long history rail", () => {
  const rail = (page: import("@playwright/test").Page) => page.locator("[data-round-nav]");
  const dots = (page: import("@playwright/test").Page) => rail(page).locator("[data-round-dot]");
  async function centreOffset(page: import("@playwright/test").Page, index: number) {
    const box = (await rail(page).boundingBox())!;
    const dot = (await dots(page).nth(index).boundingBox())!;
    return dot.y + dot.height / 2 - (box.y + box.height / 2);
  }
  async function inside(page: import("@playwright/test").Page, index: number) {
    const box = (await rail(page).boundingBox())!;
    const dot = (await dots(page).nth(index).boundingBox())!;
    return dot.y >= box.y - 1 && dot.y + dot.height <= box.y + box.height + 1;
  }

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 400 });
    await gotoScenario(page, "session-rounds-windowed");
    await expect.poll(() => page.locator("[data-round-nav-column]").evaluate((el) => (el as HTMLElement).offsetHeight)).toBeGreaterThan(400);
  });

  test("does not scroll itself under the wheel; the wheel scrolls the transcript", async ({ page }) => {
    const box = (await rail(page).boundingBox())!;
    const transcript = page.locator("[data-transcript-viewport]");
    // Parked mid-way and held still, so the only thing that can move it is the wheel below.
    await transcript.evaluate((el) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = el.scrollHeight / 2; });
    let before = -1;
    for (let i = 0; i < 20; i += 1) {
      await page.waitForTimeout(150);
      const now = await transcript.evaluate((el) => el.scrollTop);
      if (now === before) break;
      before = now;
    }
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 300);
    await expect.poll(() => transcript.evaluate((el) => el.scrollTop)).toBeGreaterThan(before + 200);
    expect(await rail(page).evaluate((el) => el.scrollTop)).toBe(0);
  });

  test("centres a selected dot in the middle, and keeps the ends at the ends", async ({ page }) => {
    const count = await dots(page).count();
    const middle = Math.floor(count / 2);
    await dots(page).nth(middle).focus();
    await dots(page).nth(middle).click();
    await expect.poll(() => centreOffset(page, middle).then(Math.abs)).toBeLessThan(10);

    await dots(page).first().focus();
    await dots(page).first().click();
    await expect.poll(() => inside(page, 0)).toBe(true);
    // At the top end, not centred: the first dot sits well above the middle.
    await expect.poll(() => centreOffset(page, 0)).toBeLessThan(-80);

    await dots(page).last().focus();
    await dots(page).last().click();
    await expect.poll(() => inside(page, count - 1)).toBe(true);
    await expect.poll(() => centreOffset(page, count - 1)).toBeGreaterThan(80);
    await page.screenshot({ path: "screenshots/round-rail-centred.png" });
  });

  // Codex review, P1: a clicked dot kept focus and pinned the rail, so the wheel moved the transcript
  // and the rail stayed put on the old dot.
  test("after a click, the wheel over the rail still moves the marker and the rail with it", async ({ page }) => {
    const count = await dots(page).count();
    const clicked = dots(page).nth(count - 2);
    const key = await clicked.getAttribute("data-round-dot");
    await clicked.click();
    await expect(page.locator(`[data-round-dot="${key}"][data-round-dot-active]`)).toHaveCount(1);
    const box = (await rail(page).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 6; i += 1) await page.mouse.wheel(0, -1500);
    await expect.poll(async () => (await roundVisibility(page)).current.includes(key!)).toBe(false);
    await expectVisibleRoundDots(page);
    const active = page.locator("[data-round-dot-active]").last();
    await expect.poll(async () => {
      const dot = (await active.boundingBox())!;
      return dot.y >= box.y && dot.y + dot.height <= box.y + box.height;
    }).toBe(true);
  });

  test("a hovered dot changes colour", async ({ page }) => {
    // One already on screen: the rail opens at its newest end. Not focused, so only the hover can change it.
    const dot = dots(page).nth((await dots(page).count()) - 3);
    const mark = dot.locator("span");
    const before = await mark.evaluate((el) => getComputedStyle(el).backgroundColor);
    await dot.hover();
    await expect.poll(() => mark.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(before);
  });
});

for (const width of [390, 1280]) {
  for (const scenario of ["session-partial-reply", "session-ui-polish", "session-rounds-tall"]) {
    test(`${scenario} has navigable dots with a minimum gap at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await gotoScenario(page, scenario);
      const dots = page.locator("[data-round-nav] button");
      await expect(dots.first()).toBeVisible();
      const dotBox = await dots.first().boundingBox();
      const roundBox = await page.locator("[data-transcript-viewport] > [data-round]").first().boundingBox();
      expect(roundBox!.x - (dotBox!.x + dotBox!.width)).toBeGreaterThanOrEqual(16);
      const cardBox = await page.locator(".cadre-composer-card").boundingBox();
      expect(cardBox!.x).toBeCloseTo(roundBox!.x, 0);
      const key = await dots.first().getAttribute("data-round-dot");
      await dots.first().click();
      await expect(page.locator(`[data-round-dot="${key}"]`)).toHaveAttribute("aria-current", "true");
      await expectVisibleRoundDots(page);
      if (scenario === "session-partial-reply") {
        await expect(dots).toHaveCount(1);
        await expect(page.locator("[data-tool-call='Bash']")).toBeVisible();
        // In the transcript: the dot just clicked is still hovered, and its summary panel quotes the
        // same answer.
        await expect(page.locator("[data-transcript-viewport]").getByText("The rebuilt client is running.", { exact: true })).toBeVisible();
      }
    });
  }
}
