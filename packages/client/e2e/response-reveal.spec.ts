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

    // Retain the start event even if the reveal ends before Playwright polls the reply.
    const starts = await page.evaluateHandle(() => {
      const names: string[] = [];
      document.addEventListener("animationstart", ({ target, animationName }) => {
        if (target instanceof HTMLElement
          && target.matches('[data-turn="assistant"]')
          && target.textContent?.trim() === "A fresh reply.") {
          names.push(animationName);
        }
      });
      window.__cadreStreamEvent?.({ kind: "assistant_text", data: { text: "A **fresh** reply." } });
      return names;
    });
    const reply = page.locator('[data-turn="assistant"]').filter({ hasText: "A fresh reply." });
    const expectedStarts = reducedMotion === "reduce" ? [] : ["response-reveal"];
    if (expectedStarts.length > 0) await expect.poll(() => starts.jsonValue()).toEqual(expectedStarts);
    await expect(reply.locator("strong")).toHaveText("fresh");
    await expect(reply).not.toHaveAttribute("data-response-reveal");
    await expect(reply).toHaveCSS("animation-name", "none");
    expect(await starts.jsonValue()).toEqual(expectedStarts);
  });
}
