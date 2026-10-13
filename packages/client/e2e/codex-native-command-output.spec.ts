import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [1440, 560]) {
  test(`native Codex command outputs remain paired at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 960 });
    await gotoScenario(page, "codex-native-command-outputs");
    await page.locator('[data-round-header] button[aria-expanded="false"]').click();
    const group = page.locator("[data-tool-run] > button");
    await expect(group).toContainText("Ran 2 commands");
    if (await group.getAttribute("aria-expanded") === "false") await group.click();
    const rows = page.locator('[data-tool-call="commandExecution"]');
    await expect(rows).toHaveCount(2);
    const tests = rows.filter({ has: page.locator('[title="Ran pnpm test"]') });
    const status = rows.filter({ has: page.locator('[title="Ran git status --short"]') });
    await tests.locator("button[aria-expanded]").click();
    await status.locator("button[aria-expanded]").click();
    await expect(tests.locator("[data-tool-input]")).toContainText("Agent input");
    await expect(tests.locator("[data-tool-input]")).toContainText("$ pnpm test");
    await expect(tests.locator("[data-tool-result]")).toContainText("CLI output");
    await expect(tests.locator("[data-tool-result]")).toContainText("Tests passed: 12");
    await expect(tests.locator("[data-tool-result]")).not.toContainText("README.md");
    await expect(status.locator("[data-tool-input]")).toContainText("Arguments");
    await expect(status.locator("[data-tool-input]")).toContainText('"max_output_tokens": 1500');
    await expect(status.locator("[data-tool-input]")).not.toContainText("README.md");
    await expect(status.locator("[data-tool-result]")).toContainText(" M README.md");
    await expect(status.locator("[data-tool-result]")).not.toContainText("Tests passed");
    await expect(status.locator("[data-tool-result]")).not.toContainText("max_output_tokens");
    await expect(page.locator("[data-tool-combined-output]")).toHaveCount(0);
    expect(await rows.evaluateAll((elements) => elements.some((el) => el.scrollWidth > el.clientWidth + 1))).toBe(false);
    await status.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `screenshots/codex-native-command-outputs-${width}.png` });
  });
}
