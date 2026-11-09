import { mkdirSync } from "node:fs";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1280]) {
  test(`active build explains missing sleep prevention and settles after cancellation at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "plugin-sleep-prevention");
    const section = page.getByTestId("plugin-sleep-prevention");
    await expect(section.locator("[role=status]")).toHaveText("Sleep prevention is unavailable. Work continues; this machine may sleep.");
    await expect(section.getByRole("button", { name: "Build editor", exact: true })).toBeDisabled();
    await expect(section.getByRole("button", { name: "Cancel", exact: true })).toBeEnabled();
    const warning = section.locator("[data-sleep-prevention]");
    const box = await warning.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    mkdirSync("screenshots", { recursive: true });
    await page.screenshot({ path: `screenshots/plugin-sleep-prevention-${width}.png`, animations: "disabled" });
    await section.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(section.locator(".ue-state")).toHaveText("cancelled");
    await expect(warning).toHaveCount(0);
  });
}
