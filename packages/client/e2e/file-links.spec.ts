/**
 * A file path in a conversation, clicked against the real workbench.
 *
 * The grammar, the scope classification and what the link *calls* are all settled by unit tests
 * (`filePaths.test.ts`, `pathScope.test.ts`, `fileLinks.test.ts`). What only this can settle is the
 * seam none of them load: that a press resolves the path against the session's cwd, registers the
 * folder, gets it past the `cadre://` provider, and lands the editor in **buddy mode's right
 * group** — a group that does not exist until the click makes one (I2).
 *
 * Its own file because CI shards by file, and `serial` because the two cases share the scenario's
 * persisted editor layout: a file left open by the first would be restored into the second and turn
 * "opens" into "was already there".
 */
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

test.describe.serial("file paths in a conversation", () => {
  test("clicking a path opens the file in the right group", async ({ page }) => {
    await gotoScenario(page, "buddy-file-link");

    // One group before: the session, full width (I1 + I3). This is what makes the assertion below
    // about the *click* rather than about a layout that was already arranged.
    await expect(page.locator(".editor-group-container")).toHaveCount(1);

    const link = page.locator('[data-cadre-file-link$="/packages/client/src/sample.ts"]');
    await expect(link).toHaveCount(1);
    // Resolved against the session's cwd, which is the whole of what a relative path needs.
    await expect(link).toHaveAttribute("data-cadre-file-link", "C:/work/cadre/packages/client/src/sample.ts");
    // Inside the project, so it carries no "outside" mark.
    await expect(link).toHaveAttribute("data-cadre-file-scope", "cwd");
    await expect(link.locator("[data-cadre-file-outside]")).toHaveCount(0);

    await link.click();

    // A second group, holding the file - and the session still alone in the first.
    await expect(page.locator(".editor-group-container")).toHaveCount(2);
    const tab = page.locator(".tabs-container .tab", { hasText: /sample\.ts/ });
    await expect(tab).toHaveCount(1);
    await expect(page.locator(".editor-group-container").first().locator(".tab")).toHaveCount(1);
  });

  test("a second press focuses the file rather than opening a twin", async ({ page }) => {
    await gotoScenario(page, "buddy-file-link");
    const link = page.locator('[data-cadre-file-link$="/packages/client/src/sample.ts"]');
    await link.click();
    await expect(page.locator(".tabs-container .tab", { hasText: /sample\.ts/ })).toHaveCount(1);

    await link.click();

    // Still one tab and still two groups: `openEditor` on an already-open resource is a focus, and
    // a third column is the defect buddy mode exists to prevent.
    await expect(page.locator(".tabs-container .tab", { hasText: /sample\.ts/ })).toHaveCount(1);
    await expect(page.locator(".editor-group-container")).toHaveCount(2);
  });

  test("a file:// filename link keeps filename-only display, shows the full path on hover, and opens in the right group", async ({ page }) => {
    await gotoScenario(page, "buddy-file-link");

    const link = page.locator('[data-cadre-file-link="C:/work/cadre/docs/BUDGETS.md"]');
    await expect(link).toHaveCount(1);
    await expect(link).toHaveText("BUDGETS.md");
    await expect(link.locator("[data-cadre-file-destination]")).toHaveCount(0);

    await link.hover();
    const tooltip = page.locator('[role="tooltip"]', { hasText: "C:/work/cadre/docs/BUDGETS.md:1" });
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveAttribute("data-side", "top");
    // Pausing inside the 6px gap bridge between link and tooltip keeps it open, and moving onto
    // the tooltip allows selecting its text without dismissing it.
    const [linkBox, tipBox] = await Promise.all([link.boundingBox(), tooltip.boundingBox()]);
    expect(linkBox).not.toBeNull();
    expect(tipBox).not.toBeNull();
    const bridgeX = linkBox!.x + linkBox!.width / 2;
    const bridgeY = (tipBox!.y + tipBox!.height + linkBox!.y) / 2;
    await page.mouse.move(bridgeX, bridgeY);
    await page.waitForTimeout(150);
    await expect(tooltip).toBeVisible();
    await page.mouse.move(tipBox!.x + 4, tipBox!.y + tipBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(tipBox!.x + tipBox!.width - 4, tipBox!.y + tipBox!.height / 2);
    await page.mouse.up();
    await page.waitForTimeout(150);
    await expect(tooltip).toBeVisible();
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toContain("BUDGETS.md");
    // No floating hover icons; actions live in the right-click context menu.
    await expect(page.locator("[data-cadre-file-actions]")).toHaveCount(0);

    await link.click({ button: "right" });
    const menu = page.locator('[data-cadre-file-actions="C:/work/cadre/docs/BUDGETS.md"]');
    await expect(menu).toBeVisible();
    await expect(menu.locator('[data-cadre-file-action="cadre"]')).toBeVisible();
    await expect(menu.locator('[data-cadre-file-action="copy"]')).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    await link.click();
    const groups = page.locator(".editor-group-container");
    await expect(groups).toHaveCount(2);
    // Session stays alone in its group; BUDGETS.md opens in the companion group.
    await expect(groups.filter({ has: page.locator(".tabs-container .tab", { hasText: /BUDGETS\.md/ }) })).toHaveCount(1);
    await expect(groups.filter({ hasNot: page.locator(".tabs-container .tab", { hasText: /BUDGETS\.md/ }) }).locator(".tab")).toHaveCount(1);
  });
});
