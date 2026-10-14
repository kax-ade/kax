import { expect } from "@playwright/test";
import { test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **No 1M switch: the CLI's own 1M models are rows of the model menu.**
 *
 * The CLI offers "Sonnet (1M context)" as a model of its own (`sonnet[1m]`), so the menu lists it
 * like any other and a spawn sends exactly that id. The switch this replaced folded a `[1m]` row onto
 * its plain sibling and decided by a hard-coded version rule which models were natively 1M, so it
 * came and went from one model to the next.
 */
test("the CLI's 1M models are menu rows of their own, and there is no switch", async ({ page }) => {
  await gotoScenario(page, "spawn-draft-1m-on");
  await expect(page.getByRole("combobox", { name: "model", exact: true })).toBeVisible();
  await expect(page.getByRole("switch", { name: "1M context" })).toHaveCount(0);

  await page.getByRole("combobox", { name: "model", exact: true }).click();
  await expect(page.getByRole("option", { name: /^Sonnet \(1M context\)/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /^Sonnet[^(]*$/ })).toBeVisible();
  await page.getByRole("option", { name: /^Sonnet \(1M context\)/ }).click();

  await page.getByRole("button", { name: "start chat", exact: true }).click();
  await expect.poll(() => page.evaluate(() =>
    window.__cadreScenario?.sent.find((command) => command.type === "session.spawn")
  )).toMatchObject({ type: "session.spawn", args: { model: "sonnet[1m]" } });
});
