import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **"Is the image done yet?" (#1387).** The scenario seeds a turn that left three image
 * generations, an Unreal build and a background shell behind, then ended.
 *
 * Layout is the claim jsdom cannot make: the row sits in the chat's column under the last message,
 * each task is one line whose status word stays on screen at a narrow width, and a long label gives
 * way rather than pushing the elapsed time out of the pane.
 */
test.describe("the background-tasks row", () => {
  test("lists each task with where it stands", async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 900 });
    await gotoScenario(page, "session-background-tasks");

    const row = page.getByTestId("background-tasks");
    await expect(row).toBeVisible();
    await expect(row.getByRole("button").first()).toContainText("Background tasks: 1 stuck · 1 failed · 2 running · 1 done");

    const items = row.locator("[data-background-task]");
    await expect(items).toHaveCount(5);
    const statuses = await items.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-task-status")));
    expect(statuses.sort()).toEqual(["done", "failed", "running", "running", "stuck"]);
    await expect(row.locator('[data-task-status="stuck"]')).toContainText("Build KnightsEditor Development");
    await expect(row.locator('[data-task-status="stuck"]')).toContainText("no update for 12 min");
    await expect(row.locator('[data-task-status="failed"]')).toContainText("The image provider refused the prompt.");

    // Every line stays inside the row: the label truncates, the elapsed time is not pushed out.
    const box = (await row.boundingBox())!;
    for (const item of await items.all()) {
      const b = (await item.boundingBox())!;
      expect(b.x + b.width).toBeLessThanOrEqual(box.x + box.width + 1);
      expect(b.height).toBeLessThan(30);
    }

    // It folds to its one-line summary.
    await row.getByRole("button").first().click();
    await expect(items).toHaveCount(0);
  });
});
