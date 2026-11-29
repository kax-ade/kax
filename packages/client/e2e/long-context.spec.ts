import { expect } from "@playwright/test";
import { test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";
import { openDraftModels } from "./_newChat.js";

/**
 * **1M is a switch on the model's own row in the menu**, decided by what the CLI listed.
 *
 * The scenario's machine lists what claude 2.1.280 does: `opus[1m]` with no plain `opus`, `sonnet`
 * beside `sonnet[1m]`, and `haiku` with no 1M form. So Sonnet is one row with a working **1M**
 * switch, Opus one row marked 1M for good, and Haiku has neither.
 */
test("a model's 1M form is a switch on its row, and the spawn sends the 1M id", async ({ page }) => {
  await gotoScenario(page, "spawn-draft-1m-on");
  const picker = page.getByTestId("composer-model");
  await openDraftModels(page);

  // One row per model: no separate "(1M context)" rows.
  await expect(page.getByRole("option", { name: /1M context/ })).toHaveCount(0);
  const sonnet = page.getByRole("option", { name: /^Sonnet/ });
  await expect(sonnet).toHaveCount(1);
  await expect(page.getByRole("option", { name: /^Opus/ }).getByTestId("model-1m-fixed")).toBeVisible();
  await expect(page.getByRole("option", { name: /^Haiku/ }).getByTestId("model-1m-switch")).toHaveCount(0);

  // The switch on Sonnet's row picks Sonnet at 1M, in one click.
  await sonnet.getByTestId("model-1m-switch").click();
  await expect(picker).toHaveText(/Sonnet · 1M/);

  // Clicking the chosen row turns 1M back off, and the switch turns it on again.
  await openDraftModels(page);
  await page.getByRole("option", { name: /^Sonnet/ }).click();
  await expect(picker).toContainText("Sonnet");
  await expect(picker).not.toContainText("1M");
  await openDraftModels(page);
  await page.getByRole("option", { name: /^Sonnet/ }).getByTestId("model-1m-switch").click();
  await expect(picker).toHaveText(/Sonnet · 1M/);

  await page.getByRole("button", { name: "start chat", exact: true }).click();
  await expect.poll(() => page.evaluate(() =>
    window.__cadreScenario?.sent.find((command) => command.type === "session.spawn")
  )).toMatchObject({ type: "session.spawn", args: { model: "sonnet[1m]" } });
});
