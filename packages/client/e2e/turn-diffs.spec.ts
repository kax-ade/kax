/**
 * Per-turn diffs (#1028): the edited-files card at the end of a turn opens the Changes tab in the
 * right group, at that turn, and at the file a row names. The jsdom tests pin the card's contents and
 * the view's scopes; this file is about the real workbench - that the click lands a Changes tab beside
 * the chat, retargets the one tab rather than opening a second, and scrolls it to the file.
 *
 * `serial` for `subagents.spec.ts`'s reason: every case opens editors into one persisted layout.
 */

import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

// Wide enough that buddy mode splits the two groups side by side, which is what these cases assert:
// below a 1448px editor area the right group stacks above the chat (`BUDDY_STACK_BELOW_PX`).
test.use({ viewport: { width: 1920, height: 800 } });

const FILES = "[data-cadre-review-pane] [data-review-file]";

test.describe.serial("turn diffs", () => {
  test("Changes switches among turns, working tree, commits, and searchable branches", async ({ page }, testInfo) => {
    await gotoScenario(page, "buddy-review-scope-menu");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const pane = page.locator("[data-cadre-review-pane]");
    const picker = pane.getByRole("button", { name: "Which edits to review" });
    const item = (name: string) => page.getByRole("menuitemradio", { name, exact: true });
    const menu = async () => {
      if (await picker.getAttribute("aria-expanded") !== "true") await picker.click();
    };
    await menu();
    await expect(item("Last turn")).toHaveAttribute("aria-checked", "true");
    await page.screenshot({ path: testInfo.outputPath("changes-scopes.png"), animations: "disabled" });
    await page.getByRole("menuitem", { name: "Turns", exact: true }).hover();
    await page.getByRole("menuitemradio", { name: /^Turn 2/ }).click();
    await expect(picker).toHaveText("Turn 2");
    for (const [label, path] of [["Uncommitted", "uncommitted.ts"], ["Unstaged", "unstaged.ts"], ["Staged", "staged.ts"]]) {
      await menu();
      await item(label!).click();
      await expect(pane.locator("[data-review-file]")).toHaveAttribute("data-review-file", path!);
      await menu();
      await expect(item(label!)).toHaveAttribute("aria-checked", "true");
    }
    await menu();
    await page.getByRole("menuitem", { name: "Committed", exact: true }).hover();
    const commit = page.getByRole("menuitemradio", { name: /keep the session name draft/ }).first();
    await expect(commit).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("changes-commits.png"), animations: "disabled" });
    await commit.click();
    await expect(pane.locator("[data-review-file]")).toHaveAttribute("data-review-file", /4f2a1c9\.tsx$/);
    await menu();
    await page.getByRole("menuitem", { name: "Committed", exact: true }).hover();
    await expect(commit).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await menu();
    await item("Branch").click();
    await expect(pane.locator("[data-review-file]")).toHaveAttribute("data-review-file", "branch-comparison.ts");
    const selector = pane.getByRole("button", { name: "Compare branch", exact: true });
    await expect(selector).toHaveText("summary-git-width");
    await selector.click();
    await page.getByRole("textbox", { name: "Search branches" }).fill("other-topic");
    await expect(page.getByRole("button", { name: "summary-git-width", exact: true })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("changes-branches.png"), animations: "disabled" });
    await page.getByRole("button", { name: "other-topic", exact: true }).click();
    await expect(selector).toHaveText("other-topic");
    await expect(picker).toHaveAttribute("data-review-git-scope", "branch:refs/heads/main:refs/heads/other-topic");
    await menu();
    await item("Last turn").click();
    await expect(picker).toHaveText("Last turn");
  });

  test("View changes opens the turn's Changes tab, and a file row opens it at that file", async ({ page }, testInfo) => {
    await gotoScenario(page, "buddy-turn-edits-card-dark");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const cards = page.locator("[data-turn-edits]");
    await expect(cards).toHaveCount(2);
    await expect(cards.nth(1)).toContainText("Edited 4 files");
    await expect(cards.nth(1).locator("[data-turn-edits-file]")).toHaveCount(3);
    const more = cards.nth(1).getByRole("button", { name: "Show 1 more file" });
    await expect(more).toHaveAttribute("aria-expanded", "false");
    await page.screenshot({ path: testInfo.outputPath("changes-card.png"), animations: "disabled" });

    const location = cards.nth(1).locator("[data-turn-edits-checkout]");
    const badge = location.locator("..");
    await expect(badge).toHaveCSS("opacity", "0");
    await expect(location).toHaveText("");
    await cards.nth(1).getByText("Edited 4 files").hover();
    await expect(badge).toHaveCSS("opacity", "1");
    await location.hover();
    await expect(badge).not.toHaveAttribute("data-tooltip-label");
    // Wait past the tooltip's hover delay before checking that nothing appeared.
    await page.waitForTimeout(500);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("changes-location.png"), animations: "disabled" });
    await page.mouse.move(0, 0);
    await expect(badge).toHaveCSS("opacity", "0");
    await location.focus();
    await expect(badge).toHaveCSS("opacity", "1");
    await expect(page.getByRole("tooltip")).toHaveCount(0);

    const viewChanges = cards.nth(1).getByRole("button", { name: "View changes" });
    await page.keyboard.press("Tab");
    await expect(viewChanges).toBeFocused();
    await expect(badge).toHaveCSS("opacity", "0");
    await viewChanges.click();
    const pane = page.locator("[data-cadre-review-pane][data-session-id='session-editor']");
    await expect(pane).toHaveCount(1);
    await expect(pane.locator("[data-review-scope]")).toHaveText(/Last turn/);
    await expect(page.locator(FILES)).toHaveCount(4);
    // Beside the chat, not instead of it.
    const groups = page.locator(".part.editor > .content .editor-group-container");
    await expect(groups).toHaveCount(2);
    await expect(groups.nth(0).locator(".cadre-session-pane[data-session-id='session-editor']")).toHaveCount(1);

    // The earlier turn's card retargets the same tab, at its one file.
    await cards.nth(0).locator("[data-turn-edits-file]").first().click();
    await expect(pane.locator("[data-review-scope]")).toHaveText(/Turn 2/);
    await expect(page.locator(FILES)).toHaveCount(1);
    await expect(page.locator(".tabs-container > .tab").filter({ hasText: "Changes" })).toHaveCount(1);

    // Revealing the last row lets it scroll the changes list to the file it names.
    await more.click();
    await expect(cards.nth(1).locator("[data-turn-edits-file]")).toHaveCount(4);
    const lastRow = cards.nth(1).locator("[data-turn-edits-file]").last();
    const path = (await lastRow.getAttribute("data-turn-edits-file"))!;
    await lastRow.click();
    await expect(pane.locator("[data-review-scope]")).toHaveText(/Last turn/);
    const target = pane.locator(`[data-review-file=${JSON.stringify(path)}]`);
    await expect(target).toBeInViewport();
    await cards.nth(1).getByRole("button", { name: "Show fewer files" }).click();
    await expect(cards.nth(1).locator("[data-turn-edits-file]")).toHaveCount(3);
  });

  test("a preview reveals its worktree badge across the title and not over the diff", async ({ page }, testInfo) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await gotoScenario(page, "buddy-turn-edits-scoped-dark");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const row = page.locator('[data-turn-edits-file$="/Sidebar.tsx"]').first();
    await row.hover();
    const title = page.locator("[data-checkout-preview]");
    const trigger = title.locator("[data-tooltip-anchor]");
    const badge = title.locator('[data-turn-edits-checkout="worktree"]');
    const tooltip = page.getByRole("tooltip").filter({ hasText: "C:/work/cadre-sidebar" });
    await expect(trigger).toHaveCSS("opacity", "0");
    await title.hover({ position: { x: 180, y: 8 } });
    await expect(trigger).toHaveCSS("opacity", "1");
    await expect(badge).toHaveText("feat/sidebar");
    await expect(badge.locator("svg")).toBeVisible();
    await badge.getByText("feat/sidebar").hover();
    await expect(tooltip).toHaveText("C:/work/cadre-sidebar");
    await page.screenshot({ path: testInfo.outputPath("worktree-directory-tooltip.png"), animations: "disabled" });
    await page.locator("[data-tooltip-rich] [data-diff-line]").first().hover();
    await expect(trigger).toHaveCSS("opacity", "0");
    await expect(tooltip).toHaveCount(0);
  });

  test("an edit call's Open diff opens the Review on that one call", async ({ page }) => {
    await gotoScenario(page, "buddy-tool-inline-diff-dark");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const call = page.locator("[data-tool-call]").filter({ has: page.locator("[data-tool-diff]") }).first();
    // The inline diff replaced the raw Edit JSON.
    await expect(call.locator('[data-tool-card] [aria-label="Input"]')).toHaveCount(0);
    await expect(call.locator("[data-tool-diff] [data-diff-line='add']").first()).toBeVisible();
    // The diff scrolls sideways inside itself; the card does not.
    const card = call.locator("[data-tool-diff]").first();
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

    await call.locator("[data-tool-open-diff]").click();
    const pane = page.locator("[data-cadre-review-pane][data-session-id='session-editor']");
    await expect(pane.locator("[data-review-scope]")).toHaveText(/One tool call/);
    await expect(pane.locator("[data-review-file]")).toHaveCount(1);
  });

  for (const width of [1920, 880]) test(`an edited-file preview matches the chat width at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await gotoScenario(page, "buddy-turn-edits-card-dark");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const row = page.locator("[data-turn-edits]").nth(1).locator("[data-turn-edits-file]").first();
    await row.hover();
    const preview = page.locator("[data-tooltip-rich] [data-diff-block]");
    await expect(preview).toBeVisible();
    const surface = page.locator('[data-tooltip-rich][data-state="open"]');
    await expect(surface).toBeVisible();
    const rowBox = (await row.boundingBox())!;
    const surfaceBox = (await surface.boundingBox())!;
    expect(Math.abs(surfaceBox.width - rowBox.width)).toBeLessThan(2);
    expect(Math.abs(surfaceBox.x - rowBox.x)).toBeLessThan(2);
    expect(surfaceBox.x).toBeGreaterThanOrEqual(0);
    expect(surfaceBox.x + surfaceBox.width).toBeLessThanOrEqual(width);
    const previewBox = await preview.boundingBox();
    expect(previewBox).not.toBeNull();
    await page.mouse.move(previewBox!.x + 12, previewBox!.y + 12, { steps: 12 });
    await expect(preview).toBeVisible();
    await expect(page.locator("[data-tooltip-rich]")).toBeVisible();
    await expect(preview.locator("[data-diff-line]").first()).toBeVisible();
    await expect(preview.locator("[data-diff-line] .tabular-nums").first()).toHaveText(/\d/);
    await page.screenshot({ path: testInfo.outputPath("file-preview.png"), animations: "disabled" });

    await page.mouse.move(0, 0);
    await expect(preview).toHaveCount(0);
    await row.focus();
    await expect(preview).toBeVisible();
  });

  test("a completed command opens its highlighted input and decoded output in the right panel", async ({ page }) => {
    await gotoScenario(page, "buddy-codex-turn-edits");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const command = page.locator('[data-tool-call="commandExecution"]');
    await command.getByRole("button", { name: "Open command in the right panel" }).click();
    const preview = page.locator("[data-cadre-review-pane] [data-command-preview]");
    await expect(preview.locator("[data-command-code]")).toContainText("sed -n '1,80p'");
    await expect(preview.locator('[data-command-code] [class^="mtk"]').first()).toBeVisible();
    await expect(preview.locator("[data-command-preview-output]")).toContainText("const BASE_MS");
    await expect(preview).toContainText("Exit code 0");
    await page.screenshot({ path: test.info().outputPath("command-preview.png") });
  });
});

