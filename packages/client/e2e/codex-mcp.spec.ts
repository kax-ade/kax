import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

test("pending Codex MCP activity is visible without a stale approval banner", async ({ page }) => {
  await gotoScenario(page, "codex-mcp-pending");
  await expect(page.getByText("The game is running. I am checking its window.")).toBeVisible();
  await expect(page.getByText(/cua_repl/).first()).toBeVisible();
  await expect(page.getByText("Permission requested: commandExecution")).toHaveCount(0);
  await expect(page.getByText("Approved by Ann")).toHaveCount(0);
});
