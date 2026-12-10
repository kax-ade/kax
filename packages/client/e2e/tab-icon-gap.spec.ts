/**
 * Regression guard for the icon-to-label gap on VS Code workbench tabs and breadcrumbs.
 *
 * Tailwind Preflight sets `box-sizing: border-box` on `*, ::before, ::after`, whereas VS Code's
 * `iconlabel.css` gives `.monaco-icon-label::before` `width: 16px; padding-right: 6px;` assuming
 * `content-box` (22px total). Under `border-box`, the 6px padding collapses into the 16px width
 * and leaves file/codicon glyphs flush against the filename.
 */
import type { Locator } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

async function expectIconLabelGap(label: Locator, description: string): Promise<void> {
  await expect(label, description).toBeVisible();

  const metrics = await label.evaluate((el) => {
    const before = getComputedStyle(el, "::before");
    const container = el.querySelector<HTMLElement>(":scope > .monaco-icon-label-container");
    if (!container) return null;
    return {
      boxSizing: before.boxSizing,
      width: Number.parseFloat(before.width),
      paddingLeft: Number.parseFloat(before.paddingLeft),
      paddingRight: Number.parseFloat(before.paddingRight),
      gapOffset: container.getBoundingClientRect().left - el.getBoundingClientRect().left,
    };
  });

  expect(metrics, `${description} metrics`).not.toBeNull();
  expect(metrics!.boxSizing).toBe("content-box");
  expect(metrics!.width).toBeGreaterThanOrEqual(16);
  expect(metrics!.paddingLeft + metrics!.paddingRight).toBeGreaterThanOrEqual(6);
  // File icons use width 16 + padding-right 6 (22px); codicon tabs use padding-left 3 + width 16 +
  // padding-right 3 (22px). Under Tailwind Preflight's border-box both collapsed to 16px.
  const expectedTotal = metrics!.paddingLeft + metrics!.width + metrics!.paddingRight;
  expect(expectedTotal).toBeGreaterThanOrEqual(22);
  expect(metrics!.gapOffset).toBeGreaterThanOrEqual(expectedTotal - 0.5);
}

test("editor tabs and breadcrumbs preserve VS Code's icon-to-label gap", async ({ page }) => {
  await gotoScenario(page, "workbench-dirty-files");

  for (const name of ["sample.ts", "session-editor"]) {
    const tab = page.locator(".tabs-container > .tab", { hasText: name });
    await expectIconLabelGap(tab.locator(".monaco-icon-label").first(), `${name} tab icon label`);
  }

  const breadcrumb = page.locator(".breadcrumbs-control .monaco-icon-label", { hasText: "sample.ts" }).first();
  await expectIconLabelGap(breadcrumb, "sample.ts breadcrumb icon label");
});
