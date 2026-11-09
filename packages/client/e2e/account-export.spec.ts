import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

// The data export (#992): the control sits in the account row beside deletion, and after the
// scenario's click it confirms the save without disturbing the deletion control.
for (const width of [390, 1024]) test(`download my data confirms a save at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 });
  await gotoScenario(page, "settings-account-export");
  await expect(page.getByRole("button", { name: "Download my data" })).toBeVisible();
  await expect(page.getByText("Your data was saved.")).toBeVisible();
  await expect(page.getByText(/stores about your account/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete account..." })).toBeVisible();
});
