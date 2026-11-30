import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test("lists chats from the attached relay checkout even with a stale daemon project ID", async ({ page }) => {
  await gotoScenario(page, "sidebar-relay-project-stale-id");
  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats.getByText("Recovered checkout chat", { exact: true })).toBeVisible();
  await expect(chats.getByText("Unattached chat", { exact: true })).toHaveCount(0);
  await chats.getByText("Recovered checkout chat", { exact: true }).hover();
  await expect(page.getByTestId("session-card-last-active")).toHaveText(/Last active [56] minutes ago/);
  await page.screenshot({ path: test.info().outputPath("relay-project-sessions.png"), animations: "disabled" });
});
