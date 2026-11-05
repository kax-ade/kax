import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test("account quota display and explicit alternate, ambient and retirement choices", async ({ page }) => {
  await gotoScenario(page, "machine-provider-accounts");
  const group = page.getByRole("region", { name: "Coding-provider accounts" });
  await expect(group.getByText("100% used", { exact: false })).toBeVisible();
  await expect(group.getByText("The provider could not report quota.")).toBeVisible();
  await expect(group.getByText("Selected for future chats")).toHaveCount(1);
  const personal = group.locator("article").filter({ hasText: "Personal" });
  await personal.getByRole("button", { name: "Use for future chats" }).click();
  await expect(personal.getByText("Selected for future chats")).toBeVisible();
  await personal.getByRole("button", { name: "Refresh quota" }).click();
  await expect(group.getByRole("alert")).toContainText("no running CADRE chat");
  await expect(personal.getByText("Selected for future chats")).toBeVisible();
  await group.getByRole("button", { name: "Use ambient CLI login for future chats" }).click();
  await expect(group.getByText("Future chats use the ambient CLI login")).toBeVisible();
  await personal.getByRole("button", { name: "Use for future chats" }).click();
  await personal.getByRole("button", { name: "Retire", exact: true }).click();
  await expect(personal.getByText("Retired", { exact: true })).toBeVisible();
  await expect(group.getByText("Future chats use the ambient CLI login")).toBeVisible();
  await group.getByLabel("Account display name").fill("Travel");
  await group.getByRole("button", { name: "Create account" }).click();
  await expect(group.getByText("Travel", { exact: true })).toBeVisible();
});
