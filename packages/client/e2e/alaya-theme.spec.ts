import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

// Each case opens Settings and the workbench; keep those boots sequential within this file.
test.describe.configure({ mode: "default" });

for (const mode of ["light", "dark"] as const) {
  for (const width of [390, 1280]) {
    test(`Alaya Lab is selectable with offline fonts in ${mode} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.abort());
      await gotoScenario(page, "settings-appearance", { query: { mode } });
      const appearance = page.getByTestId("appearance-settings");
      const oldBodyFont = await page.evaluate(() => document.documentElement.style.getPropertyValue("--font-body"));
      await appearance.getByRole("combobox", { name: "theme", exact: true }).click();
      await page.getByRole("option", { name: "Alaya Lab", exact: true }).click();
      await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--background"))).toBe(mode === "dark" ? "#131d20" : "#f3f7f7");
      expect(await page.evaluate(() => document.documentElement.style.getPropertyValue("--font-body"))).toBe(oldBodyFont);
      await appearance.getByRole("button", { name: "Use theme fonts", exact: true }).click();
      await expect(appearance.getByRole("combobox", { name: "display font", exact: true })).toContainText("Geologica");
      await expect(appearance.getByRole("combobox", { name: "body font", exact: true })).toContainText("Geologica");
      expect(await page.evaluate(async () => {
        const faces = await document.fonts.load('400 14px "Geologica"');
        return faces.length > 0 && faces.every((face) => face.status === "loaded");
      })).toBe(true);
      expect(await appearance.evaluate((element) => getComputedStyle(element).fontFamily)).toContain("Geologica");
      expect(await appearance.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      await page.screenshot({ path: `screenshots/alaya-lab-settings-${mode}-${width}.png`, animations: "disabled" });

      await gotoScenario(page, "buddy-alaya-lab", { query: { mode } });
      await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
      expect(await page.evaluate(() => document.documentElement.style.getPropertyValue("--primary"))).toBe("#80eaff");
      expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toContain("Geologica");
      // The theme's text weight - Gear Zero's 400 since 2026-10-28 - and its 450 medium, served by the
      // bundled variable face rather than snapped to a cut.
      expect(await page.evaluate(() => getComputedStyle(document.body).fontWeight)).toBe("400");
      expect(await page.evaluate(() => getComputedStyle(document.body).fontSize)).toBe("14px");
      expect(await page.evaluate(async () => {
        const faces = await document.fonts.load('450 14px "Geologica"');
        return faces.length > 0 && faces.every((face) => face.status === "loaded" && face.weight === "100 900");
      })).toBe(true);
      await page.screenshot({ path: `screenshots/alaya-lab-workbench-${mode}-${width}.png`, animations: "disabled" });
    });
  }
}
