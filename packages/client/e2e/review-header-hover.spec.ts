/**
 * A Review file header is `sticky`, so the diff scrolls **under** it. Its hover used to swap the
 * opaque background for `--accent`, which is translucent, and the hovered file name sat over the
 * code beneath it. The tint is now layered over the opaque background.
 */
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test("a hovered Review file header stays opaque", async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 900 });
  await gotoScenario(page, "buddy-git-commit-review");
  const header = page.locator("[data-cadre-review-pane] [data-review-file] > button").first();
  await expect(header).toBeVisible();
  await header.hover();
  const style = await header.evaluate((el) => {
    const computed = getComputedStyle(el);
    return { color: computed.backgroundColor, image: computed.backgroundImage };
  });
  // Opaque: `rgb(...)`, or `rgba(..., 1)`. A translucent colour is what let the diff show through.
  const alpha = /rgba\([^)]*,\s*([\d.]+)\)/.exec(style.color)?.[1];
  expect(alpha === undefined ? 1 : Number(alpha), `background ${style.color}`).toBe(1);
  // And the hover still says something: the tint is drawn over it.
  expect(style.image).toContain("gradient");
  await page.screenshot({ path: "screenshots/review-header-hover.png" });
});
