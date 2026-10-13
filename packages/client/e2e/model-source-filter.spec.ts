import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * Switching a source off on a machine's Models list hides its models, and the choice is written to
 * the settings document — so it is still off after a restart, and the model menus honour it.
 */
test("switching Upstream off hides the endpoint's models and is saved", async ({ page }) => {
  await gotoScenario(page, "machine-settings-providers-model-refresh");
  const endpointOnly = page.getByText("claude-fable-5-1", { exact: true });
  await expect(endpointOnly).toBeVisible();

  await page.getByRole("button", { name: "Upstream", exact: true, pressed: true }).click();
  await expect(endpointOnly).toHaveCount(0);
  // A model both sides name stays: it is still the CLI's.
  await expect(page.getByText("claude-sonnet-5", { exact: true }).first()).toBeVisible();

  const saved = await page.evaluate(() => localStorage.getItem("cadre.settings"));
  expect(JSON.parse(saved ?? "{}").hiddenModelSources).toEqual({ claude: ["upstream"] });

  await page.getByRole("button", { name: "Upstream", exact: true, pressed: false }).click();
  await expect(endpointOnly).toBeVisible();
});
