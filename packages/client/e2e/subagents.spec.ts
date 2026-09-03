/**
 * Native subagents in buddy mode - `docs/superpowers/specs/2026-09-03-native-subagents-design.md`.
 *
 * The claims that need a real workbench: a child opens as a **reference** (§2.4), so it lands in the
 * right group with the parent still in the left group and still the active session; and the child's
 * pane is **read-only** (§2.1) - no composer, a note naming the parent. Everything a jsdom test can say
 * about the board, the strip and the previewer's list is said in their own unit tests; this file is
 * about where things land and what a child's pane ends in.
 *
 * `serial`, because every case here opens editors into one persisted layout and the enforcement loop
 * reacts to all of them - two cases arranging the same groups at once is the flake the base config
 * warns about.
 */

import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

const CHILD = "agent-a1d1f8561a527f516";
const FINISHED = "019ed048-1212-75e2-b6b0-7417d7c26b7f";

test.describe.serial("native subagents in buddy mode", () => {
  test("a subagent opens in the right group, read-only, and the parent keeps the left one", async ({ page }) => {
    await gotoScenario(page, "buddy-subagent-open");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const groups = page.locator(".part.editor > .content .editor-group-container");
    await expect(groups).toHaveCount(2);
    // Left: the parent, as the one session editor I1 allows. Right: the child, as a reference.
    await expect(groups.nth(0).locator(".cadre-session-pane[data-session-id='session-editor']")).toHaveCount(1);
    const pane = groups.nth(1).locator(`[data-cadre-subagent-pane][data-session-id='${CHILD}']`);
    await expect(pane).toHaveCount(1);
    // The reference keeps its tab - it is the close button - where the chat group hides its own.
    await expect(groups.nth(1).locator(".tabs-container > .tab").filter({ hasText: "Refactor the parser tests" })).toBeVisible();

    // Read-only: no composer anywhere in the child's pane, and the note says why and names the parent.
    await expect(pane.locator("[data-cadre-composer]")).toHaveCount(0);
    const note = pane.locator("[data-testid='subagent-read-only']");
    await expect(note).toBeVisible();
    await expect(note).toContainText("read-only");
    await expect(note).toContainText("session-editor");
    // The parent's pane, beside it, still has its composer.
    await expect(groups.nth(0).locator("[data-cadre-composer]")).toBeVisible();

    // And the parent is still the conversation: the store did not follow the editor.
    expect(await page.evaluate(() => window.__cadreWorkbench!.activeSessionId())).toBe("session-editor");
  });

  test("clicking a strip row opens that subagent beside the chat", async ({ page }) => {
    await gotoScenario(page, "buddy-subagents-strip");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(page.locator(".part.editor > .content .editor-group-container")).toHaveCount(1);
    // The strip lists the running child only; the closed Codex child is not a row here.
    await expect(page.locator("[data-testid='subagent-row']")).toHaveCount(1);

    await page.locator(`[data-testid='subagent-row'][data-session-id='${CHILD}']`).click();

    const pane = page.locator(`[data-cadre-subagent-pane][data-session-id='${CHILD}']`);
    await expect(pane).toBeVisible();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const groups = page.locator(".part.editor > .content .editor-group-container");
    await expect(groups).toHaveCount(2);
    await expect(groups.nth(1).locator("[data-cadre-subagent-pane]")).toHaveCount(1);
    expect(await page.evaluate(() => window.__cadreWorkbench!.activeSessionId())).toBe("session-editor");
  });

  test("the board's own row opens the child too", async ({ page }) => {
    await gotoScenario(page, "buddy-subagents-strip");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    // Expand the board, then click the delegation whose child the roster holds.
    await page.locator("[data-testid='agent-board'] > button").click();
    const rows = page.locator("[data-testid='agent-board-subagent']");
    await expect(rows).toHaveCount(2);
    await rows.filter({ hasText: "Write the migration" }).click();

    await expect(page.locator(`[data-cadre-subagent-pane][data-session-id='${FINISHED}']`)).toBeVisible();
  });

  test("the previewer lists every subagent and opens one in its place", async ({ page }) => {
    await gotoScenario(page, "buddy-subagents-preview");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const rows = page.locator("[data-testid='preview-subagent-row']");
    await expect(rows).toHaveCount(2);
    // Newest first, and the finished one is listed here where the strip no longer shows it.
    await expect(rows.nth(0)).toContainText("Write the migration");
    await expect(rows.nth(0)).toContainText("ended");
    await expect(rows.nth(1)).toContainText("Refactor the parser tests");

    await rows.nth(0).click();

    // The child arrives in the right group and the placeholder gives way to it, exactly as a file
    // would make it (`planBuddyLayout` closes the placeholder once a real reference is open).
    await expect(page.locator(`[data-cadre-subagent-pane][data-session-id='${FINISHED}']`)).toBeVisible();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(page.locator("[data-cadre-preview-empty]")).toHaveCount(0);
    await expect(page.locator(".part.editor > .content .editor-group-container")).toHaveCount(2);
  });
});
