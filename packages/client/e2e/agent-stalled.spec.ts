import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **A step that has stopped moving (#1396).** The scenario seeds a `sleep 900` started twelve
 * minutes ago with nothing since, which is past the default ten-minute threshold.
 *
 * Layout is the claim jsdom cannot make: the notice is its own row under the activity line, both of
 * its buttons stay inside the pane at a narrow width, and the line still carries the interrupt.
 */
test.describe("the stalled-step notice", () => {
  test("names the step, says how long, and offers Interrupt and continue", async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 720 });
    await gotoScenario(page, "session-agent-stalled");

    const line = page.getByTestId("agent-activity");
    await expect(line).toBeVisible();
    await expect(line.getByTestId("agent-no-progress")).toHaveText("no progress for 12 min");

    const notice = page.getByTestId("agent-stalled");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("Running sleep… has made no progress for 12 min.");
    const go = notice.getByRole("button", { name: "Interrupt and continue" });
    const wait = notice.getByRole("button", { name: "Keep waiting" });
    await expect(go).toBeVisible();
    await expect(wait).toBeVisible();

    // Below the line, not beside it, and nothing spills past the notice's own edge.
    const lineBox = (await line.boundingBox())!;
    const box = (await notice.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(lineBox.y + lineBox.height);
    for (const button of [go, wait]) {
      const b = (await button.boundingBox())!;
      expect(b.x + b.width).toBeLessThanOrEqual(box.x + box.width + 1);
    }

    await wait.click();
    await expect(notice).toBeHidden();
    // The line itself stays: snoozing the notice is not pretending the step moved.
    await expect(line.getByTestId("agent-no-progress")).toBeVisible();
  });
});
