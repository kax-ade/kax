import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const vendor of ["claude", "codex"] as const) {
  test(`an exited ${vendor} session can select its next model`, async ({ page }) => {
    await gotoScenario(page, "session-model-picker-exited", { query: { vendor } });
    await expect(page.getByRole("note", { name: "session resumes on send" })).toHaveCount(0);
    const picker = page.getByTestId("composer-model");
    await expect(picker).toBeEnabled();
    await picker.click();
    if (await page.locator(".effort-panel").count()) await page.locator(".effort-panel").getByRole("button").last().click();
    await page.getByRole("option", { name: vendor === "codex" ? "GPT-5 mini" : "Haiku", exact: true }).click();
    const model = vendor === "codex" ? "gpt-5-mini" : "haiku";
    await expect.poll(() => page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.setModel")))
      .toEqual([expect.objectContaining({ type: "session.setModel", model })]);
    expect(await page.evaluate(() => window.__cadreScenario!.sent.some((command) => command.type === "session.input"))).toBe(false);
    await page.screenshot({ path: `screenshots/exited-session-model-${vendor}.png`, animations: "disabled" });
  });
}
