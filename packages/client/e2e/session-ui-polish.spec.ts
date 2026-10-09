import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1280]) {
  test(`completed mirror keeps its summary and read-only metadata visible at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "session-ui-polish");
    const summary = page.locator("[data-session-summary]");
    await expect(summary.getByRole("heading", { name: "Session summary" })).toBeVisible();
    await expect(summary.locator("strong")).toHaveText("client rebuild");
    await expect(summary.locator("li")).toHaveCount(2);
    await expect(summary.locator("button, [data-log-card]")).toHaveCount(0);

    const rail = page.locator("[data-round-nav] button");
    await expect(rail).toHaveCount(1);
    const fold = page.locator("[data-round-header] button");
    await expect(fold).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator('[data-tool-call="Bash"]')).toHaveCount(0);
    await rail.click();
    await expect(summary).toBeVisible();
    await fold.click();
    await expect(fold).toHaveAttribute("aria-expanded", "true");

    const notice = page.getByRole("button", { name: /Claude 2\.1\.280, process 4821/ });
    await expect(notice).toBeVisible();
    const noticeBox = await notice.boundingBox();
    for (const id of ["composer-provider", "composer-model", "composer-permission-mode"]) {
      const metadata = page.getByTestId(id);
      await expect(metadata).toBeVisible();
      await expect(metadata).toBeDisabled();
      const box = await metadata.boundingBox();
      expect(box!.y).toBeGreaterThanOrEqual(noticeBox!.y + noticeBox!.height);
    }
    await expect(page.getByTestId("composer-provider")).toContainText("claude");
    await expect(page.getByTestId("composer-model")).not.toHaveText(/^Model$/);
    await expect(page.getByTestId("composer-permission-mode")).toContainText("No approvals");
    await expect(page.getByRole("textbox", { name: "Message" })).toBeDisabled();
  });
}

test("keeps recorded Codex settings visible during a relay outage", async ({ page }) => {
  await gotoScenario(page, "session-ui-polish-offline");
  await expect(page.locator("[data-round-header] button")).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("composer-model")).toContainText("gpt-5.6-sol");
  await expect(page.getByTestId("composer-model")).toBeDisabled();
  await expect(page.getByTestId("composer-native-approval-policy")).toContainText("on-request");
  await expect(page.getByTestId("composer-native-approval-policy")).toBeDisabled();
  await expect(page.getByRole("button", { name: /click to take over/ })).toHaveCount(0);
});
