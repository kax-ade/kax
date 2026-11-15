import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1280]) {
  test(`process identity stays in the confirmation dialog at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "session-process-version");
    const notice = page.getByRole("button", { name: "Take over", exact: true });
    await expect(notice).toBeVisible();
    const backdrop = page.locator("[data-occupied-composer-backdrop]");
    await expect(backdrop).toHaveCSS("backdrop-filter", "blur(1.5px)");
    const cardBox = await page.locator(".cadre-composer-card").boundingBox();
    const blurBox = await backdrop.boundingBox();
    expect(blurBox!.height).toBeCloseTo(cardBox!.height, 0);
    expect(blurBox!.width).toBeCloseTo(cardBox!.width, 0);
    await expect(page.getByTestId("composer-model")).toBeVisible();
    await expect(page.getByTestId("composer-model")).toBeDisabled();
    await expect(page.locator("[data-occupied-process]")).toHaveCount(0);
    await expect(page.locator("[data-occupied-composer-notice]")).not.toContainText("codex 0.160.0");
    await notice.click();
    await expect(page.getByRole("dialog")).toContainText("codex 0.160.0, process 4822");
  });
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

    const notice = page.getByRole("button", { name: "Take over", exact: true });
    await expect(notice).toBeVisible();
    const noticeBox = await page.locator("[data-occupied-composer-notice]").boundingBox();
    await expect(page.getByTestId("composer-provider")).toHaveCount(0);
    for (const id of ["composer-model", "composer-permission-mode"]) {
      const metadata = page.getByTestId(id);
      await expect(metadata).toBeVisible();
      await expect(metadata).toBeDisabled();
      const box = await metadata.boundingBox();
      expect(box!.y).toBeGreaterThanOrEqual(noticeBox!.y + noticeBox!.height);
    }
    await expect(page.getByTestId("composer-model").locator('[data-provider-icon="claude"]')).toBeVisible();
    await expect(page.getByTestId("composer-model")).not.toHaveText(/^Model$/);
    await expect(page.getByTestId("composer-permission-mode")).toContainText("Full access");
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
  await expect(page.getByRole("button", { name: "Take over", exact: true })).toHaveCount(0);
});

test("a long process notice wraps above the read-only toolbar on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await gotoScenario(page, "session-process-version", { query: { "long-process": "1" } });
  const notice = page.locator("[data-occupied-composer-notice]");
  const noticeBox = await notice.boundingBox();
  const settingsBox = await page.locator("[data-read-only-session-settings]").boundingBox();
  const cardBox = await page.locator(".cadre-composer-card").boundingBox();
  expect(cardBox!.x).toBeGreaterThanOrEqual(0);
  expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(390);
  expect(noticeBox!.x + noticeBox!.width).toBeLessThanOrEqual(390);
  expect(noticeBox!.y + noticeBox!.height).toBeLessThanOrEqual(settingsBox!.y);
  expect(await notice.evaluate((element) => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight)).toBe(true);
});

test("a clicked Retry icon loses its label when the pointer leaves", async ({ page }) => {
  await gotoScenario(page, "session-process-version");
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await retry.click();
  await expect(page.getByRole("tooltip")).toHaveText("Retry");
  await page.mouse.move(10, 100);
  await expect(retry).toBeFocused();
  await expect(page.getByRole("tooltip")).toHaveCount(0);
});

test("locked action labels still open on keyboard focus", async ({ page }) => {
  await gotoScenario(page, "session-process-version");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.mouse.move(10, 100);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Take over", exact: true })).toBeFocused();
  await expect(page.getByRole("tooltip")).toHaveText("Take over");
});

for (const action of ["Take over", "Fork chat"]) {
  test(`${action} tooltip stays closed after a pointer dismisses its dialog`, async ({ page }) => {
    await gotoScenario(page, "session-process-version");
    const opener = page.getByRole("button", { name: action, exact: true });
    await opener.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await page.mouse.move(10, 100);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
  });
}
