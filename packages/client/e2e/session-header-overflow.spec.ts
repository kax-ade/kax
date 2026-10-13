import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * The session header's worktree actions fold into its "…" menu on a narrow row (#998).
 *
 * In buddy mode the header is portaled into a 40px title strip that cannot wrap, so at a narrow
 * window Merge / Discard / Open review used to crush the title to nothing. In a real browser because
 * the fold is driven by the laid-out width, which jsdom does not have. Each case boots its own
 * scenario, so the file stays parallel.
 */

const strip = (page: Page) => page.locator(".cadre-session-titlebar [data-session-mode-anchor]");

test("a wide strip keeps the worktree actions inline", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 800 });
  await gotoScenario(page, "buddy-worktree-session");
  for (const name of ["Merge", "Discard", "Open Review"]) {
    await expect(strip(page).getByRole("button", { name, exact: true })).toBeVisible();
  }
});

test("a narrow strip folds them into the menu, and they still act", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await gotoScenario(page, "buddy-worktree-session");
  const row = strip(page);
  await expect(row.getByTestId("session-header-more")).toBeVisible();
  await expect(row.getByRole("button", { name: "Merge", exact: true })).toHaveCount(0);
  // The title keeps its room: the whole point of folding.
  expect((await row.getByLabel("session name").boundingBox())!.width).toBeGreaterThan(100);
  // The strip is exactly as tall as before; nothing wrapped onto a second line.
  expect((await row.boundingBox())!.height).toBeLessThanOrEqual(40);

  await row.getByTestId("session-header-more").click();
  await expect(page.getByTestId("session-header-merge")).toBeVisible();
  await expect(page.getByTestId("session-header-discard")).toBeVisible();
  await page.getByTestId("session-header-open-review").click();
  // The item runs the same command the inline button does.
  await expect.poll(() => page.evaluate(() =>
    (window.__cadreScenario?.sent ?? []).some(
      (command) => command.type === "worktree.openReview" && (command as { worktreeId?: string }).worktreeId === "wt-sidebar",
    ),
  )).toBe(true);
});

/*
 * One mounted header, resized in place across the 760px fold in both directions: the fold follows
 * a live resize (not only the first measurement), and settles rather than flickering, because
 * folding does not change the strip's own width.
 */
test("follows a live resize across the fold, both ways, without flickering", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 800 });
  await gotoScenario(page, "buddy-worktree-session");
  const row = strip(page);
  const merge = row.getByRole("button", { name: "Merge", exact: true });
  await expect(merge).toBeVisible();

  // Derive the window widths from the measured sidebar and gutters so the row crosses 760px.
  const outsideRow = 1400 - (await row.boundingBox())!.width;
  for (const [width, inline] of [[outsideRow + 755, false], [outsideRow + 765, true], [outsideRow + 755, false], [1400, true]] as const) {
    await page.setViewportSize({ width, height: 800 });
    await expect(merge).toHaveCount(inline ? 1 : 0);
    const rowWidth = (await row.boundingBox())!.width;
    expect(inline ? rowWidth >= 760 : rowWidth < 760).toBe(true);
    const readings = new Set<string>();
    for (let i = 0; i < 5; i += 1) {
      readings.add(`${Math.round((await row.boundingBox())!.width)}:${await merge.count()}`);
      await page.waitForTimeout(100);
    }
    expect([...readings]).toHaveLength(1);
  }
});
