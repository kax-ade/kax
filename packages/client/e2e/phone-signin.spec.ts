import { mkdirSync } from "node:fs";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

test.describe.serial("phone-approved sign-in", () => {
  test.beforeAll(() => {
    mkdirSync("screenshots", { recursive: true });
  });

  test("desktop phone sign-in displays QR code, formatted code, copyable URL, and matching fingerprint", async ({ page }) => {
    await gotoScenario(page, "signin-phone-qr");
    await expect(page.getByTestId("phone-signin-qr")).toBeVisible();
    await expect(page.getByTestId("phone-signin-code")).toHaveText("ABCD-2345");
    await expect(page.getByTestId("phone-signin-url")).toHaveText(
      "https://relay.test/device?user_code=ABCD2345",
    );
    const desktopFp = await page.getByTestId("phone-signin-fingerprint").textContent();
    expect(desktopFp).toMatch(/^\d{3}-\d{3}$/);
    await page.screenshot({ path: "screenshots/signin-phone-qr.png", animations: "disabled" });

    // The approving phone scenario uses the same requesting device key and must show the exact same fingerprint.
    await page.setViewportSize({ width: 390, height: 844 });
    await gotoScenario(page, "signin-phone-approve");
    await expect(page.getByTestId("approve-signin-review")).toBeVisible();
    await expect(page.getByTestId("approve-signin-device-kind")).toHaveText("Desktop app");
    await expect(page.getByTestId("approve-signin-fingerprint")).toHaveText(desktopFp ?? "");
    await expect(page.getByTestId("approve-signin-from")).toHaveText("203.0.113.42");
    await page.screenshot({ path: "screenshots/signin-phone-approve-390.png", animations: "disabled" });
  });

  test("mobile drawer workspace menu offers Approve a sign-in when signed in", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await gotoScenario(page, "mobile-shell-signed-in");
    await page.getByRole("button", { name: "Open sidebar" }).click();
    await page.getByTestId("mobile-workspace").click();
    await expect(page.getByRole("button", { name: "Approve a sign-in" })).toBeVisible();
    await page.getByRole("button", { name: "Approve a sign-in" }).click();
    await expect(page.getByTestId("approve-signin-dialog")).toBeVisible();
  });
});
