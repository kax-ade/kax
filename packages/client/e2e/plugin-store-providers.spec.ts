import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * Claude, Codex and Antigravity are plugins (spec 2026-10-15 "Built-in provider plugins"): the Store lists
 * them with the bundled plugins, draws each as its own agent, offers an **Agent** filter that holds
 * exactly the three, and lets one be turned off and on like any other plugin.
 */
for (const width of [390, 1280]) {
  test(`the Store lists the agent providers as plugins at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await gotoScenario(page, "plugin-store-providers");
    const catalog = page.getByRole("list", { name: "Plugin Store", exact: true });
    await expect(catalog.getByText("Claude", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Agent", exact: true }).click();
    const cards = catalog.getByRole("listitem");
    await expect(cards).toHaveCount(3);
    for (const [name, vendor] of [["Claude", "claude"], ["Codex", "codex"], ["Antigravity", "gemini"]] as const) {
      const card = cards.filter({ has: page.getByText(name, { exact: true }) });
      await expect(card).toHaveCount(1);
      // Drawn as the agent, with the logo the rest of the app uses for it.
      await expect(card.locator(`[data-provider-icon="${vendor}"]`)).toHaveCount(1);
      expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth), `${name} fits its card`).toBe(true);
    }
    // Waited for, not assumed: an <img> still loading draws nothing, and a capture a moment early shows
    // an empty tile where the logo belongs. Codex is a CSS mask rather than an <img>, so it has none.
    await catalog.locator("img[data-provider-icon]").evaluateAll((icons) =>
      Promise.all(icons.map((icon) => (icon as HTMLImageElement).decode())));
    await page.screenshot({ path: `test-results/plugin-store-providers-${width}.png` });
  });
}
