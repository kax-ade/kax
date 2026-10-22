import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * #1380 items 2-5: Home lists what the machine found about its own setup, a vendor-file fix shows
 * the edit and asks before anything is sent, and the change can be undone from the panel after its
 * finding has gone. Unserved models are hidden in CADRE's own pickers, with an Undo.
 *
 * Serial: the model hide is persisted to the origin the scenarios share.
 */
test.describe.serial("Home's machine environment check", () => {
  test("lists each issue, confirms a vendor-file edit, and undoes it", async ({ page }) => {
    await gotoScenario(page, "local-home-machine-environment");
    const panel = page.getByTestId("environment-check");
    await expect(panel.getByTestId("environment-finding-environment:mcp-unreachable:codex:unityMCP"))
      .toContainText("Codex's MCP server unityMCP does not answer at http://127.0.0.1:8080/mcp");
    await expect(panel.getByTestId("environment-finding-environment:config-unknown-key:codex:features.rmcp_client"))
      .toContainText("Codex ignores features.rmcp_client");
    await expect(panel.getByTestId("environment-finding-environment:notify-missing:codex:notify"))
      .toContainText("codex-notify.exe");
    await expect(panel.getByTestId("environment-finding-environment:endpoint-unreachable:machine:ANTHROPIC_BASE_URL"))
      .toHaveAttribute("data-severity", "error");
    await expect(panel).toContainText("59 models in Codex's list are not served by");
    await page.screenshot({ path: "screenshots/local-home-machine-environment-findings.png", animations: "disabled", fullPage: true });

    await panel.getByTestId("environment-finding-environment:mcp-unreachable:codex:unityMCP").getByTestId("environment-fix-edit").click();
    const dialog = page.getByTestId("config-edit-dialog");
    await expect(dialog.getByTestId("config-edit-key")).toHaveText("mcp_servers.unityMCP.enabled");
    await expect(dialog.getByTestId("config-edit-before")).toHaveText("not set");
    await expect(dialog.getByTestId("config-edit-after")).toHaveText("false");
    await page.screenshot({ path: "screenshots/local-home-machine-environment-confirm.png", animations: "disabled" });
    await dialog.getByTestId("config-edit-confirm").click();

    const change = panel.getByTestId("environment-change");
    await expect(change).toContainText("Changed mcp_servers.unityMCP.enabled");
    await expect(change).toContainText("config.toml.cadre-backup-");
    await expect(panel.getByTestId("environment-finding-environment:mcp-unreachable:codex:unityMCP")).toHaveCount(0);
    await page.screenshot({ path: "screenshots/local-home-machine-environment-changed.png", animations: "disabled", fullPage: true });
    await change.getByTestId("environment-change-undo").click();
    await expect(change).toContainText("Restored");
    await expect(panel.getByTestId("environment-finding-environment:mcp-unreachable:codex:unityMCP")).toBeVisible();
  });

  test("hides the unserved models in CADRE, and Undo brings them back", async ({ page }) => {
    await gotoScenario(page, "local-home-machine-environment");
    const panel = page.getByTestId("environment-check");
    await panel.getByTestId("environment-fix-hide-models").click();
    await expect(panel.getByTestId("environment-hid")).toContainText("59 models hidden");
    await expect(panel.getByTestId("environment-fix-hide-models")).toHaveCount(0);
    await panel.getByTestId("environment-hid-undo").click();
    await expect(panel.getByTestId("environment-fix-hide-models")).toBeVisible();
  });
});
