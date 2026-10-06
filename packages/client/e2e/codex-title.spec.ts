import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test("an existing Codex session shows the task objective instead of the control envelope", async ({ page }) => {
  await gotoScenario(page, "sidebar-codex-internal-title");
  const title = "rebuild local lively and fix the settings panel";
  await expect(page.getByRole("button", { name: new RegExp(`^open session ${title},`) })).toBeVisible();
  const card = page.getByRole("dialog", { name: `details for ${title}`, exact: true });
  await expect(card).toBeVisible();
  await expect(card.locator("[data-session-card-title]")).toHaveText(title);
  await expect(page.getByText(/Continue working toward the active thread goal/)).toHaveCount(0);
});
