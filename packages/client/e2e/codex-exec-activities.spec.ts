import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [1440, 560]) {
  test(`Codex exec shows edits and commands at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 960 });
    await gotoScenario(page, "codex-exec-activities");
    await page.locator('[data-round-header] button[aria-expanded="false"]').click();
    const closedGroups = page.locator('[data-tool-run] > button[data-tool-toggle="false"]');
    while (await closedGroups.count() > 0) await closedGroups.first().click();
    await expect(page.locator("[data-round-header]")).toContainText("1m 22s");
    await expect(page.locator("[data-tool-spinner]")).toHaveCount(0);
    const script = page.locator('[data-tool-call="js"]');
    await expect(script.locator("[data-tool-activity]")).toHaveText("Reading the test results");
    const groupHeader = page.locator("[data-tool-run]").filter({ has: script }).locator(":scope > button");
    const compactLabel = groupHeader.getByText("Ran commands", { exact: true });
    const counts = groupHeader.getByText("Ran 2 commands", { exact: true });
    await page.mouse.move(0, 0);
    await expect(compactLabel).toBeVisible();
    await expect(counts).toBeHidden();
    await expect(groupHeader).toHaveAccessibleDescription("Ran 2 commands");
    const restColor = await compactLabel.evaluate((label) => getComputedStyle(label).color);
    await groupHeader.hover();
    await expect(compactLabel).toBeHidden();
    await expect(counts).toBeVisible();
    expect(await counts.evaluate((label) => getComputedStyle(label).color)).not.toBe(restColor);
    await page.mouse.move(0, 0);
    await expect(compactLabel).toBeVisible();
    await groupHeader.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(groupHeader).toBeFocused();
    await expect(counts).toBeVisible();
    await script.locator("button[data-tool-toggle]").click();
    await expect(script.locator("[data-tool-card]")).toContainText("console.log(results)");
    await expect(script.locator("[data-tool-result]")).toContainText("16 tests passed");
    await expect(page.locator('[data-tool-call="exec_command"]').filter({ hasText: "check-detached-process" })).toHaveAttribute("data-tool-state", "finished");
    const rows = page.locator('[data-tool-call="exec"]');
    await expect(rows).toHaveCount(4);
    await expect(page.locator('[data-tool-file-row="src/a.ts"]')).toHaveText(/Edited\s*a\.ts/);
    await expect(rows.nth(0)).toContainText("Ran");
    await expect(rows.nth(0)).toContainText("pnpm test");
    await expect(rows.nth(1)).toContainText("Edit");
    await expect(rows.nth(1)).toContainText("Ran");
    const toggle = rows.nth(1).locator('[data-tool-call="exec_command"] button[data-tool-toggle]');
    await expect(toggle).toContainText("pnpm lint");
    await expect(toggle).not.toHaveAttribute("title");
    const operations = rows.nth(2).locator("[data-tool-activity-row]");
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
    // This wrapper only polls a process started elsewhere. Keep its output available without
    // drawing a row for each write_stdin call or counting either one as a new command.
    const polling = rows.nth(3);
    await expect(polling.locator("[data-tool-activity-row]")).toHaveCount(1);
    await expect(polling.locator("[data-tool-activity]")).toHaveText("Used");
    await polling.locator("button[data-tool-toggle]").click();
    await expect(polling.locator("[data-tool-activity-row]")).toHaveCount(1);
    const pollOutput = polling.locator("[data-tool-card] [data-tool-result]").getByText("Output received and input sent.");
    await expect(pollOutput).toBeVisible();
    await expect(page.locator('[data-tool-call="write_stdin"]')).toHaveCount(0);
    const background = page.locator('[data-tool-call="exec_command"]').filter({ hasText: "verify-background" });
    await expect(background.locator("[data-tool-activity]")).toHaveText("Ran");
    await background.locator("button[data-tool-toggle]").click();
    await expect(background.locator("[data-tool-result]").getByText(/Check started\.\s+Check finished\./)).toBeVisible();
    const commands = rows.nth(2).locator('[data-tool-call="exec_command"]');
    const batchGroup = page.locator("[data-tool-run]").filter({ has: page.locator('[data-tool-call="exec_command"] [data-tool-target]', { hasText: "git diff --check" }) });
    await expect(batchGroup.locator(":scope > button")).toContainText("Ran commands");
    await commands.nth(0).locator("button[data-tool-toggle]").click();
    await expect(commands.nth(0).locator("button[data-tool-toggle]")).toContainText("Ran command in 1.2s");
    await expect(commands.nth(0).locator("button[data-tool-toggle]")).not.toContainText("pnpm test");
    await expect(commands.nth(0).locator("[data-tool-card]")).toContainText("$ pnpm test");
    await expect(commands.nth(0).locator("[data-tool-card]")).toContainText("Command 0 output");
    await expect(commands.nth(0).locator("[data-tool-card]")).not.toContainText("Command 1 output");
    await expect(commands.nth(1).locator("[data-tool-card]")).toHaveCount(0);
    await commands.nth(1).locator("button[data-tool-toggle]").click();
    await expect(commands.nth(0).locator("[data-tool-card]")).toHaveCount(1);
    await expect(commands.nth(1).locator("[data-tool-card]")).toContainText("Command 1 output");
    await expect(commands.nth(1).locator("[data-tool-card]")).not.toContainText("Command 0 output");
    await expect(commands.nth(1)).toHaveAttribute("data-tool-state", "failed");
    await expect(commands.nth(0)).toHaveAttribute("data-tool-state", "ok");
    await toggle.click();
    await expect(toggle).toContainText("Ran command");
    const command = rows.nth(1).locator('[data-tool-call="exec_command"]');
    await expect(command.locator("[data-tool-combined-output]")).toContainText("Patch and lint finished.");
    await expect(page.locator("[data-codex-execution-details]")).toHaveCount(0);
    const overflows = await rows.evaluateAll((elements) => elements.some((el) => el.scrollWidth > el.clientWidth + 1));
    expect(overflows).toBe(false);
    await batchGroup.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `screenshots/codex-exec-activities-${width}.png` });
  });
}
