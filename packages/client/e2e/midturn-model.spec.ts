import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/** #1418: the model can be chosen while a reply is running; the engine cannot. */
test("a model picked mid-turn is sent for the next turn while the engine stays idle-only", async ({ page }) => {
  await gotoScenario(page, "session-model-picker-midturn");
  if (await page.locator(".effort-panel").count()) await page.locator(".effort-panel").getByRole("button").last().click();
  await expect(page.getByRole("navigation").getByRole("button", { name: "Codex", exact: true })).toBeDisabled();
  await page.getByRole("option", { name: "Sonnet", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.setModel")))
    .toEqual([expect.objectContaining({ type: "session.setModel", model: "sonnet" })]);
  expect(await page.evaluate(() => window.__cadreScenario!.sent.some((command) => command.type === "session.input"))).toBe(false);
});

test("a model the daemon holds for the next turn says so beside the picker", async ({ page }) => {
  await gotoScenario(page, "session-model-next-turn");
  await expect(page.getByTestId("composer-model")).toContainText("Sonnet");
  await expect(page.getByTestId("composer-model-next-turn")).toHaveText("Takes effect next turn");
});
