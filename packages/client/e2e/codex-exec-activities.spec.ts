import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [1440, 560]) {
  test(`Codex exec shows edits and commands at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 960 });
    await gotoScenario(page, "codex-exec-activities");
    await page.locator('[data-round-header] button[aria-expanded="false"]').click();
    const closedGroups = page.locator('[data-tool-run] > button[aria-expanded="false"]');
    while (await closedGroups.count() > 0) await closedGroups.first().click();
    const rows = page.locator('[data-tool-call="exec"]');
    await expect(rows).toHaveCount(5);
    await expect(rows.nth(0)).toContainText("Edited");
    await expect(rows.nth(0)).toContainText("src/a.ts");
    await expect(rows.nth(1)).toContainText("Ran");
    await expect(rows.nth(1)).toContainText("pnpm test");
    await expect(rows.nth(2)).toContainText("Edited");
    await expect(rows.nth(2)).toContainText("Ran");
    const toggle = rows.nth(2).locator('[data-tool-call="exec_command"] button[aria-expanded]');
    await expect(toggle).toHaveAttribute("title", "Ran pnpm lint");
    const operations = rows.nth(3).locator("[data-tool-activity-row]");
    await expect(operations).toHaveCount(3);
    const bounds = await operations.evaluateAll((elements) => elements.map((element) => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    }));
    for (let index = 1; index < bounds.length; index++) {
      expect(bounds[index]!.top).toBeGreaterThanOrEqual(bounds[index - 1]!.bottom);
    }
    for (const operation of await operations.all()) {
      await expect(operation.locator("[data-tool-activity]")).toHaveText("Ran");
    }
    await expect(rows.nth(4)).toContainText("Checked command output");
    await expect(rows.nth(4)).toContainText("Sent input to command");
    await expect(rows.nth(4).locator("[data-tool-activity-row]")).not.toContainText(["write_stdin", "write_stdin"]);
    const commands = rows.nth(3).locator('[data-tool-call="exec_command"]');
    const batchGroup = page.locator("[data-tool-run]").filter({ has: page.locator('[data-tool-call="exec_command"] [title="Ran git diff --check"]') });
    await expect(batchGroup.locator(":scope > button")).toContainText("Ran 3 commands");
    await commands.nth(0).locator("button[aria-expanded]").click();
    await expect(commands.nth(0).locator("button[aria-expanded]")).toContainText("Ran command in 1.2s");
    await expect(commands.nth(0).locator("button[aria-expanded]")).not.toContainText("pnpm test");
    await expect(commands.nth(0).locator("[data-tool-card]")).toContainText("$ pnpm test");
    await expect(commands.nth(0).locator("[data-tool-card]")).toContainText("Command 0 output");
    await expect(commands.nth(0).locator("[data-tool-card]")).not.toContainText("Command 1 output");
    await expect(commands.nth(1).locator("[data-tool-card]")).toHaveCount(0);
    await commands.nth(1).locator("button[aria-expanded]").click();
    await expect(commands.nth(0).locator("[data-tool-card]")).toHaveCount(1);
    await expect(commands.nth(1).locator("[data-tool-card]")).toContainText("Command 1 output");
    await expect(commands.nth(1).locator("[data-tool-card]")).not.toContainText("Command 0 output");
    await expect(commands.nth(1)).toHaveAttribute("data-tool-state", "failed");
    await expect(commands.nth(0)).toHaveAttribute("data-tool-state", "ok");
    await toggle.click();
    await expect(toggle).toContainText("Ran command");
    const edit = rows.nth(2).locator('[data-tool-call="apply_patch"]');
    await edit.locator("button[aria-expanded]").click();
    await expect(edit.locator("[data-tool-card]")).toContainText("tools.apply_patch");
    await expect(edit.locator("[data-tool-combined-output]")).toContainText("Patch and lint finished.");
    await expect(page.locator("[data-codex-execution-details]")).toHaveCount(0);
    const overflows = await rows.evaluateAll((elements) => elements.some((el) => el.scrollWidth > el.clientWidth + 1));
    expect(overflows).toBe(false);
    await batchGroup.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `screenshots/codex-exec-activities-${width}.png` });
  });
}
