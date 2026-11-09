import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

// #1383: a conversation that fills most of the model's context suggests a new chat, above the
// composer, and offers to start one in the same folder; dismissing it takes it away.
test("a long conversation suggests a new chat and can be dismissed", async ({ page }) => {
  await gotoScenario(page, "session-long-conversation");
  const hint = page.getByTestId("long-conversation-hint");
  await expect(hint).toBeVisible();
  await expect(hint).toContainText("72%");
  await expect(hint.getByRole("button", { name: "New chat" })).toBeVisible();
  await hint.getByRole("button", { name: "Dismiss" }).click();
  await expect(hint).toHaveCount(0);
});

// The picker sits beside the app's own language and persists what it was set to.
test("the agent reply language is chosen in Appearance", async ({ page }) => {
  await gotoScenario(page, "settings-appearance");
  const picker = page.getByLabel("agent reply language");
  await expect(picker).toHaveText("Not set");
  await picker.click();
  await page.getByRole("option", { name: "日本語" }).click();
  await expect(picker).toHaveText("日本語");
});
