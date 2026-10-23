/**
 * Background shells in buddy mode - `docs/superpowers/specs/2026-09-07-claude-shells-design.md`.
 *
 * The claims that need a real workbench: a shell opens as a **reference** (§2.6), so it lands in the
 * right group with the parent still in the left group and still the active session; its pane shows
 * the command's output as the daemon hands it over in windows; and it is **read-only** - no composer,
 * a note naming the parent. What a jsdom test can say about the board, the strip and the pane's
 * polling is said in their own unit tests; this file is about where things land and what arrives.
 *
 * `serial`, for `subagents.spec.ts`'s reason: every case opens editors into one persisted layout.
 */

import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { openSummaryCard } from "./_summary.js";

// Wide enough that buddy mode splits the two groups side by side, which is what these cases assert:
// below a 1448px editor area the right group stacks above the chat (`BUDDY_STACK_BELOW_PX`).
test.use({ viewport: { width: 1920, height: 800 } });

const RUNNING = "bn0zrmlgx";

test.describe.serial("background shells in buddy mode", () => {
  test("a shell opens in the right group with its live output, read-only, and the parent keeps the left one", async ({ page }) => {
    await gotoScenario(page, "buddy-shell-open");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const groups = page.locator(".part.editor > .content .editor-group-container");
    await expect(groups).toHaveCount(2);
    await expect(groups.nth(0).locator(".cadre-session-pane[data-session-id='session-editor']")).toHaveCount(1);
    const pane = groups.nth(1).locator(`[data-cadre-shell-pane][data-task-id='${RUNNING}']`);
    await expect(pane).toHaveCount(1);
    // The tab is titled from the row's label, and kept: it is the reference's close button.
    await expect(groups.nth(1).locator(".tabs-container > .tab").filter({ hasText: "Run the e2e suite" })).toBeVisible();

    // The header is the row: label, command, running.
    await expect(pane.locator("[data-testid='shell-label']")).toHaveText("Run the e2e suite");
    await expect(pane).toContainText("pnpm --filter @cadre/client test:e2e");
    await expect(pane.locator("[data-testid='shell-status']")).toContainText("running");

    // Both windows the mock daemon serves land, in order: the tail first, then what was appended.
    const log = pane.locator("[data-testid='shell-log']");
    await expect(log).toContainText("Running 24 tests using 4 workers");
    await expect(log).toContainText("buddy.spec.ts:19 keeps the chat on the left");
    const text = (await log.textContent()) ?? "";
    expect(text.indexOf("app-boot.spec.ts")).toBeLessThan(text.indexOf("buddy.spec.ts"));

    // Read-only: no composer in the shell's pane, and the note names the parent.
    await expect(pane.locator("[data-cadre-composer]")).toHaveCount(0);
    const note = pane.locator("[data-testid='shell-read-only']");
    await expect(note).toBeVisible();
    await expect(note).toContainText("read-only");
    await expect(groups.nth(0).locator("[data-cadre-composer]")).toBeVisible();
    expect(await page.evaluate(() => window.__cadreWorkbench!.activeSessionId())).toBe("session-editor");
  });

  test("the Summary card lists the running shell, and clicking it opens the pane beside the chat", async ({ page }) => {
    await gotoScenario(page, "buddy-shells-strip");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(page.locator(".part.editor > .content .editor-group-container")).toHaveCount(1);
    await openSummaryCard(page);
    const running = page.locator(`[data-testid='summary-shell'][data-task-id='${RUNNING}']`);
    await expect(running).toContainText("running");

    await running.click();

    const pane = page.locator(`[data-cadre-shell-pane][data-task-id='${RUNNING}']`);
    await expect(pane).toBeVisible();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const groups = page.locator(".part.editor > .content .editor-group-container");
    await expect(groups).toHaveCount(2);
    await expect(groups.nth(1).locator("[data-cadre-shell-pane]")).toHaveCount(1);
    expect(await page.evaluate(() => window.__cadreWorkbench!.activeSessionId())).toBe("session-editor");
  });

  test("the Summary card lists the finished shell with its exit code, and opens its row", async ({ page }) => {
    await gotoScenario(page, "buddy-shells-strip");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await openSummaryCard(page);
    const rows = page.locator("[data-testid='summary-shell']");
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: "Run the e2e suite" })).toContainText("running");
    const finished = rows.filter({ hasText: "Build the daemon" });
    await expect(finished).toContainText("done");
    await expect(finished).toContainText("exit code 0");

    await finished.click();
    const pane = page.locator("[data-cadre-shell-pane][data-task-id='b7d0neabc']");
    await expect(pane).toBeVisible();
    // Nothing answers this task's read in the scenario: the pane says so and keeps its header.
    await expect(pane.locator("[data-testid='shell-label']")).toHaveText("Build the daemon");
    await expect(pane.locator("[data-testid='shell-status']")).toContainText("exit code 0");
  });
});
