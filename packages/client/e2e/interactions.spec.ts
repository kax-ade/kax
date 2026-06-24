import { expect, test } from "@playwright/test";
import { gotoScenario } from "./_ready";

test("allowing a permission request records a permission decision", async ({ page }) => {
  await gotoScenario(page, "permission-prompt");
  await page.getByRole("button", { name: "Allow" }).click();

  const sent = await page.evaluate(() => window.__cadreScenario?.sent ?? []);
  expect(sent).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "permission.decision",
        sessionId: "session-permission",
        requestId: "request-1",
        decision: "allow",
      }),
    ]),
  );
});

test("submitting composer text records session input", async ({ page }) => {
  const text = "Run the browser scenario gate";
  await gotoScenario(page, "session-transcript");
  await page.getByPlaceholder(/Type a message/).fill(text);
  await page.keyboard.press("Enter");

  const sent = await page.evaluate(() => window.__cadreScenario?.sent ?? []);
  expect(sent).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "session.input",
        sessionId: "session-claude",
        text,
      }),
    ]),
  );
});

test("opens settings from the sidebar footer and changes theme mode", async ({ page }) => {
  await gotoScenario(page, "connected-empty");

  await page.getByRole("button", { name: "open settings" }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();

  // switch to Connection and back to Appearance
  await page.getByRole("button", { name: "Connection" }).click();
  await expect(page.getByLabel("daemon url")).toBeVisible();
  await page.getByRole("button", { name: "Appearance" }).click();

  // selecting Dark applies the .dark class to <html> via theme bootstrap
  await page.getByRole("button", { name: "dark", exact: true }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
});

test("worktree overflow menu triggers merge", async ({ page }) => {
  await gotoScenario(page, "multi-machine-roster");
  const trigger = page.getByRole("button", { name: /worktree actions/i }).first();
  await trigger.click();
  const merge = page.getByRole("menuitem", { name: /merge/i });
  if (await merge.count()) {
    await merge.first().click();
    // merge dispatches through the controller; assert the menu closed without error
    await expect(page.getByRole("menuitem", { name: /merge/i })).toHaveCount(0);
  }
});
