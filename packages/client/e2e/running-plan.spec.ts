import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.describe("running plan checklist", () => {
  test("renders inline above the activity line in wide mode alongside the Summary card, and collapses to the current step", async ({ page }) => {
    await page.setViewportSize({ width: 1320, height: 840 });
    await gotoScenario(page, "session-running-plan");

    const plan = page.locator('[data-transcript-viewport] [data-testid="running-plan"]');
    const activity = page.locator('[data-transcript-viewport] [data-testid="agent-activity"]');
    await expect(plan).toBeVisible();
    await expect(activity).toBeVisible();
    await expect(page.getByTestId("summary-card")).toBeVisible();

    const planBox = (await plan.boundingBox())!;
    const activityBox = (await activity.boundingBox())!;
    expect(planBox.y + planBox.height).toBeLessThanOrEqual(activityBox.y + 1);

    const toggle = plan.getByTestId("running-plan-toggle");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(toggle).toContainText("Plan 1/4");

    const items = plan.getByTestId("running-plan-item");
    await expect(items).toHaveCount(4);
    await expect(items.nth(0)).toHaveAttribute("data-status", "completed");
    await expect(items.nth(1)).toHaveAttribute("data-status", "in_progress");
    await expect(items.nth(1)).toHaveAttribute("aria-current", "step");
    await expect(items.nth(2)).toHaveAttribute("data-status", "pending");
    await expect(items.nth(3)).toHaveAttribute("data-status", "pending");

    await page.screenshot({ path: "screenshots/running-plan-wide.png", animations: "disabled" });

    // Collapsing keeps the active step visible inline on the toggle row.
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(plan.getByTestId("running-plan-list")).toHaveCount(0);
    await expect(plan.getByTestId("running-plan-current")).toHaveText(
      "Render the live plan checklist below the transcript",
    );

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(items).toHaveCount(4);
  });

  test("stays visible inline in narrow mode even when the Summary card is closed", async ({ page }) => {
    await page.setViewportSize({ width: 760, height: 840 });
    await gotoScenario(page, "session-running-plan");

    await expect(page.getByTestId("summary-card")).toHaveCount(0);
    const plan = page.locator('[data-transcript-viewport] [data-testid="running-plan"]');
    await expect(plan).toBeVisible();
    await expect(plan.getByTestId("running-plan-item")).toHaveCount(4);

    await page.screenshot({ path: "screenshots/running-plan-narrow.png", animations: "disabled" });
  });
});
