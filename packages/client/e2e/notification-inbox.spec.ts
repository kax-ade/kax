import { mkdirSync } from "node:fs";
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const mode of ["light", "dark"]) {
  test(`inbox requests stay waiting after reading, resolve from events, and safely activate (${mode})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoScenario(page, "notification-inbox", { query: { mode } });
    const bell = page.getByRole("button", { name: "Notifications (6 need attention)" });
    await expect(bell).toBeVisible();
    await bell.click();
    const dialog = page.getByRole("dialog", { name: "Notifications", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("Waiting for you", { exact: true })).toHaveCount(2);
    await expect(page.locator('[data-notification-kind="plan"]')).toContainText("Add the pond");
    await expect(page.locator('[data-notification-kind="task"]')).toContainText("Paint the water lilies");
    await expect(dialog.getByRole("button", { name: /Stopped: Earlier sketch/ })).toBeDisabled();
    mkdirSync("screenshots", { recursive: true });
    await page.screenshot({ path: `screenshots/notification-inbox-${mode}.png`, animations: "disabled" });
    await dialog.getByRole("button", { name: "Mark all read" }).click();
    await dialog.getByRole("button", { name: "Clear read activity" }).click();
    await expect(dialog.getByText("The paths are ready to explore.")).toHaveCount(0);
    await expect(dialog.getByText("Waiting for you", { exact: true })).toHaveCount(2);
    await page.evaluate(() => {
      window.__cadreStreamEvent?.({ kind: "question_answered", data: { requestId: "garden-q", outcome: "answered" } });
      window.__cadreStreamEvent?.({ kind: "approval_resolved", data: { requestId: "garden-p", decision: "deny" } });
    });
    await expect(dialog.getByText("Waiting for you", { exact: true })).toHaveCount(0);
    await dialog.getByRole("button", { name: /Plan: Garden workshop/ }).click();
    await expect(dialog).toHaveCount(0);
    const commands = await page.evaluate(() => window.__cadreScenario?.sent ?? []);
    expect(commands.some((command) => command.type === "session.attach" && command.sessionId === "inbox-garden")).toBe(true);
    expect(commands.some((command) => command.type.includes("approv") || command.type.includes("answer"))).toBe(false);
  });
}
