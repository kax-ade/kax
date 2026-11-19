import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`only live replies reveal (${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await gotoScenario(page, "session-rounds-windowed-live");
    await expect(page.locator('[data-turn="assistant"]').first()).toBeVisible();
    await expect(page.locator("[data-response-reveal]")).toHaveCount(0);

    await page.evaluate(() => window.__cadreStreamEvent?.({ kind: "state_update", data: { state: "running" } }));
    await page.evaluate(() => window.__cadreStreamEvent?.({ kind: "status", data: { phase: "thinking_tokens" } }));
    await expect(page.getByTestId("agent-activity")).toContainText("Thinking");
    await expect(page.locator("[data-round]").getByText("Thinking", { exact: false })).toHaveCount(0);
    await page.evaluate(() => window.__cadreStreamEvent?.({ kind: "status", data: { phase: "responding" } }));
    await expect(page.getByTestId("agent-activity")).not.toContainText("Thinking");

    await page.evaluate(() => window.__cadreStreamEvent?.({ kind: "assistant_text", data: { text: "A **fresh** reply." } }));
    const reply = page.locator('[data-turn="assistant"]').filter({ hasText: "A fresh reply." });
    await expect(reply).toHaveCSS("animation-name", reducedMotion === "reduce" ? "none" : "response-reveal");
    await expect(reply.locator("strong")).toHaveText("fresh");
    await expect(reply).toHaveCSS("animation-name", "none");
  });
}
