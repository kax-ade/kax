import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test("Antigravity tool rows render in CADRE format with shell cards and inline diffs", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 960 });
  await gotoScenario(page, "agy-tool-rows");

  const group = page.locator("[data-tool-run] > button[data-tool-toggle]").first();
  if (await group.getAttribute("data-tool-toggle") === "false") await group.click();

  // read_file renders as Read AGENTS.md with file-read kind
  const readRow = page.locator('[data-tool-call="read_file"]');
  await expect(readRow).toHaveAttribute("data-tool-kind", "read");
  await expect(readRow.locator("[data-tool-activity]")).toHaveText("Read");
  await expect(readRow.locator("[data-tool-target]")).toHaveText("AGENTS.md");

  // run_command (ok) renders as Shell card with command and clean output
  const okCmd = page.locator('[data-tool-call="run_command"]').first();
  await expect(okCmd).toHaveAttribute("data-tool-kind", "shell");
  await okCmd.locator("button[data-tool-toggle]").click();
  await expect(okCmd.locator("[data-tool-card]")).toContainText("Shell");
  await expect(okCmd.locator("[data-tool-card]")).toContainText("git status -sb");
  await expect(okCmd.locator("[data-tool-card]")).toContainText("M packages/client/src/App.tsx");

  // edit_file and write_file render as FileToolCall rows with inline diffs
  const fileRows = page.locator("[data-tool-file-row]");
  await expect(fileRows).toHaveCount(2);
  const editButton = fileRows.nth(0).getByRole("button", { name: "Edited App.tsx", exact: true });
  await expect(editButton).toBeVisible();
  await editButton.click();
  await expect(fileRows.nth(0).locator("[data-diff-line]")).toHaveCount(2);
  await expect(fileRows.nth(1).getByRole("button", { name: "Created newHelper.ts", exact: true })).toBeVisible();

  // search_web, call_mcp_tool, invoke_subagent render with their CADRE kinds
  await expect(page.locator('[data-tool-call="search_web"]')).toHaveAttribute("data-tool-kind", "web");
  const mcpRow = page.locator('[data-tool-call="call_mcp_tool"]');
  await expect(mcpRow).toHaveAttribute("data-tool-kind", "mcp");
  await expect(mcpRow.locator("[data-tool-target]")).toHaveText("overleaf.list_files");
  const agentRow = page.locator('[data-tool-call="invoke_subagent"]');
  await expect(agentRow).toHaveAttribute("data-tool-kind", "agent");
  await expect(agentRow.locator("[data-tool-target]")).toHaveText("Codebase Researcher");

  // Failing run_command shows Exit code 1 verdict on hover
  const failCmd = page.locator('[data-tool-call="run_command"]').nth(1);
  await expect(failCmd).toHaveAttribute("data-tool-state", "failed");
  const failToggle = failCmd.locator("[data-tool-toggle]");
  await failToggle.hover();
  await expect(failToggle.locator("[data-tool-failed]")).toHaveText("Exit code 1");

  // Background run_command folds its SYSTEM_MESSAGE completion into the card and leaves no system_message rows inline
  await expect(page.locator("[data-log-row]")).toHaveCount(0);
  await expect(page.locator("[data-tool-run]")).toHaveCount(1);
  const bgCmd = page.locator('[data-tool-call="run_command"]').nth(2);
  await expect(bgCmd).toHaveAttribute("data-tool-state", "ok");
  await bgCmd.locator("button[data-tool-toggle]").click();
  await expect(bgCmd.locator("[data-tool-card]")).toContainText("✓ 42 tests passed");
  await expect(bgCmd.locator("[data-tool-card]")).not.toContainText("Tool is running as a background task");
  await expect(bgCmd.locator("[data-tool-card]")).not.toContainText("Log: file:///");
  await expect(bgCmd).toContainText("1m 07s");

  await page.mouse.move(1099, 1);
  await page.screenshot({ path: "screenshots/agy-tool-rows.png", animations: "disabled" });
});
