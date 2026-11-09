import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { mkdirSync } from "node:fs";
test.beforeAll(() => { mkdirSync("screenshots", { recursive: true }); });
test("coordinator package renders results and routes reviewed landing through host confirmation", async ({ page }) => {
  await gotoScenario(page, "project-coordinator-dark");
  const view = page.frameLocator('iframe[title="Project Coordinator"]');
  await view.getByRole("button", { name: "Improve player movement · ready", exact: true }).click();
  await expect(view.getByText("1. decision: Keep keyboard controls", { exact: true })).toBeVisible();
  await expect(view.locator("pre").filter({ hasText: "player/controller.gd" })).toBeVisible();
  await view.getByRole("button", { name: "Preview landing", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(view.getByRole("heading", { name: "Review landing", exact: true })).toBeVisible();
  await page.screenshot({ path: "screenshots/project-coordinator-dark.png" });
  await view.getByRole("button", { name: "Land reviewed changes", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(view.getByRole("button", { name: "Land reviewed changes", exact: true })).toHaveCount(0);
});
test("coordinator frame remains usable in the light narrow layout", async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 900 }); await gotoScenario(page, "project-coordinator-light");
  const view = page.frameLocator('iframe[title="Project Coordinator"]');
  await expect(view.getByRole("heading", { name: "Project Coordinator", exact: true })).toBeVisible();
  await expect(view.locator("html")).not.toHaveClass(/dark/);
  await expect(view.locator("html")).toHaveCSS("background-color", /rgb\(2\d\d, 2\d\d, 2\d\d\)/);
  await view.getByRole("button", { name: "Improve player movement · ready", exact: true }).click();
  await expect(view.getByRole("button", { name: "Stop and checkpoint", exact: true })).toBeVisible();
  await page.screenshot({ path: "screenshots/project-coordinator-light.png" });
});
