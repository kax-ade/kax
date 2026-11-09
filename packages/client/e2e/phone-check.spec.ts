import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
test("packaged Phone Check frame shows truthful metrics, routes a saved report id and stops without auto fixing", async ({
  page,
}) => {
  await gotoScenario(page, "buddy-phone-check");
  const frame = page.frameLocator('iframe[title="Phone Check"]');
  await expect(
    frame.getByRole("heading", { name: "Phone Check", exact: true }),
  ).toBeVisible();
  await expect(
    frame.getByText("Desktop Chrome, not a real phone"),
  ).toBeVisible();
  await expect(frame.getByText("23.4 callbacks/s")).toBeVisible();
  await expect(frame.getByText("84% busy")).toBeVisible();
  await expect(frame.locator(".revision")).toContainText("7".repeat(64));
  await page.screenshot({
    path: "screenshots/phone-check-wide.png",
    fullPage: true,
  });
  expect(await page.evaluate(() => window.__cadrePhoneCheckFixture?.sent)).toBe(
    "",
  );
  await frame
    .getByRole("button", { name: "Ask agent to fix", exact: true })
    .click();
  await expect(frame.locator(".ask-status")).toContainText("Sent to this chat");
  expect(
    await page.evaluate(() => window.__cadrePhoneCheckFixture?.sent),
  ).toContain("Captured revision: " + "7".repeat(64));
  await frame.getByRole("button", { name: "Run check", exact: true }).click();
  await expect(frame.getByRole("button", { name: "Stop check" })).toBeEnabled();
  await frame.getByRole("button", { name: "Stop check" }).click();
  await expect(frame.locator(".status")).toContainText("Check stopped");
});

test("Phone Check project report stays readable at wide and narrow widths", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  await gotoScenario(page, "buddy-phone-check-report");
  const frame = page.frameLocator('iframe[title="Phone Check"]');
  await expect(frame.getByText("23.4 callbacks/s")).toBeVisible();
  await expect(
    frame.getByRole("button", { name: "Ask agent to fix", exact: true }),
  ).toBeDisabled();
  await page.screenshot({
    path: "screenshots/phone-check-report-wide.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 720, height: 1100 });
  await expect(
    frame.getByText("Desktop Chrome, not a real phone"),
  ).toBeVisible();
  await frame.locator(".report").scrollIntoViewIfNeeded();
  await expect(frame.getByText("23.4 callbacks/s")).toBeVisible();
  await page.screenshot({
    path: "screenshots/phone-check-report-narrow.png",
    fullPage: true,
  });
});
