/**
 * Subagents in buddy mode - `docs/superpowers/specs/2026-09-02-subagents-design.md`.
 *
 * The one claim that needs a real workbench is §2.4: a subagent opens as a **reference**, so it lands
 * in the right group, the parent keeps the left group, and focusing the child moves neither the
 * sidebar highlight nor the active session. Everything a jsdom test can say about the strip and the
 * previewer's list is said in their own unit tests; this file is about where things land.
 *
 * `serial`, because every case here opens editors into one persisted layout and the enforcement loop
 * reacts to all of them - two cases arranging the same groups at once is the flake the base config
 * warns about.
 */

import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.describe.serial("subagents in buddy mode", () => {
  test("a subagent opens in the right group and the parent keeps the left one", async ({ page }) => {
    await gotoScenario(page, "buddy-subagent-open");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const groups = page.locator(".part.editor > .content .editor-group-container");
    await expect(groups).toHaveCount(2);
    // Left: the parent, as the one session editor I1 allows. Right: the child, as a reference.
    await expect(groups.nth(0).locator(".cadre-session-pane[data-session-id='session-editor']")).toHaveCount(1);
    await expect(groups.nth(1).locator("[data-cadre-subagent-pane][data-session-id='session-sub-a']")).toHaveCount(1);
    // The reference keeps its tab - it is the close button - where the chat group hides its own.
    await expect(groups.nth(1).locator(".tabs-container > .tab").filter({ hasText: "Refactor the parser tests" })).toBeVisible();

    // The child has a composer of its own, which is what "type into it" means.
    await expect(groups.nth(1).locator("[data-cadre-composer]")).toBeVisible();

    // And the parent is still the conversation: the store did not follow the editor.
    expect(await page.evaluate(() => window.__cadreWorkbench!.activeSessionId())).toBe("session-editor");
  });

  test("clicking a strip row opens that subagent beside the chat", async ({ page }) => {
    await gotoScenario(page, "buddy-subagents-strip");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(page.locator(".part.editor > .content .editor-group-container")).toHaveCount(1);

    await page.locator("[data-testid='subagent-row'][data-session-id='session-sub-a']").click();

    const pane = page.locator("[data-cadre-subagent-pane][data-session-id='session-sub-a']");
    await expect(pane).toBeVisible();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const groups = page.locator(".part.editor > .content .editor-group-container");
    await expect(groups).toHaveCount(2);
    await expect(groups.nth(1).locator("[data-cadre-subagent-pane]")).toHaveCount(1);
    // The child took the focus; the parent is still the active session.
    expect(await page.evaluate(() => window.__cadreWorkbench!.activeSessionId())).toBe("session-editor");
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
    await expect(page.locator("[data-testid='subagent-row']")).toHaveCount(1);

    await rows.nth(0).click();

    // The child arrives in the right group and the placeholder gives way to it, exactly as a file
    // would make it (`planBuddyLayout` closes the placeholder once a real reference is open).
    await expect(page.locator("[data-cadre-subagent-pane][data-session-id='session-sub-b']")).toBeVisible();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(page.locator("[data-cadre-preview-empty]")).toHaveCount(0);
    await expect(page.locator(".part.editor > .content .editor-group-container")).toHaveCount(2);
  });
});
