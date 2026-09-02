/**
 * The MCP column, driven through the real workbench.
 *
 * The unit tests prove the strip counts and the panel lists; what only this can prove is the seam
 * between them and VS Code — that pressing the strip *opens a tab*, that the tab lands in buddy
 * mode's right group and creates it (I2: the group exists iff a reference is open, and this is a
 * reference that is not a file), and that a second press focuses the one tab rather than adding a
 * twin. Every one of those is a registration in `mcpPane.tsx` that no jsdom test loads.
 *
 * `serial`, because the cases share the scenario's persisted editor layout: a column left open by
 * one case would be restored into the next and turn "opens" into "was already there".
 */
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

test.describe.serial("the MCP column", () => {
  test("the strip says what is wrong and opens the column in the right group", async ({ page }) => {
    await gotoScenario(page, "buddy-mcp-strip");

    // One group before: the session, full width (I1 + I3).
    await expect(page.locator(".editor-group-container")).toHaveCount(1);
    const strip = page.getByTestId("mcp-strip");
    await expect(strip).toHaveText("1 MCP server connected · 1 failed · 1 starting");

    await strip.getByRole("button").click();

    // The column is an editor in a second group, and the body is the panel over the same roster.
    await expect(page.locator(".editor-group-container")).toHaveCount(2);
    const tab = page.locator(".tabs-container .tab", { hasText: /^MCP$/ });
    await expect(tab).toHaveCount(1);
    const pane = page.locator("[data-cadre-mcp-pane]");
    await expect(pane).toHaveCount(1);
    await expect(pane.getByTestId("mcp-server")).toHaveCount(3);
    // Problems first: the failed one leads, with the vendor's own words.
    await expect(pane.getByTestId("mcp-server").first()).toContainText("perforce");
    await expect(pane.getByTestId("mcp-server").first()).toContainText("program not found");
    // The session did not move: it still holds the left group alone.
    await expect(page.locator(".editor-group-container").first().locator(".tab")).toHaveCount(1);

    // A second press is a focus, not a second column.
    await strip.getByRole("button").click();
    await expect(tab).toHaveCount(1);
    await expect(page.locator(".editor-group-container")).toHaveCount(2);
  });

  test("the palette opens it too", async ({ page }) => {
    await gotoScenario(page, "buddy-mcp-strip");
    await expect(page.locator("[data-cadre-mcp-pane]")).toHaveCount(0);
    await page.evaluate(() => window.__cadreWorkbench!.runCommand("cadre.mcp.open"));
    await expect(page.locator("[data-cadre-mcp-pane]")).toHaveCount(1);
    await expect(page.locator(".tabs-container .tab", { hasText: /^MCP$/ })).toHaveCount(1);
  });
});
