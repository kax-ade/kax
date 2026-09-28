/**
 * #1035: a subagent opens in its own tab from the delegation's tool row and from the per-turn
 * "Subagents (N)" list, its tab says whose subagent it is and shows the child's own transcript, and a
 * subagent never becomes a sidebar row of its own.
 *
 * `serial`: every case opens editors into one persisted buddy layout (see `subagents.spec.ts`).
 */

import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

const DONE = "agent-c0ffee5eed0000001";
const CHAT_LIST = "chats";

test.describe.serial("subagents open in a panel", () => {
  test("the per-turn list names every subagent and opens one beside the chat", async ({ page }) => {
    await gotoScenario(page, "buddy-subagents-turn-list");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const list = page.locator("[data-turn-summary-section='subagents']");
    await expect(list.getByText("Subagents (5)")).toBeVisible();
    const statuses = await list.locator("[data-subagent-row]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-subagent-status")));
    expect(statuses).toEqual(["running", "completed", "completed", "failed", "cancelled"]);

    await list.locator(`[data-testid='turn-subagent-open'][data-session-id='${DONE}']`).click();
    const pane = page.locator(`[data-cadre-subagent-pane][data-session-id='${DONE}']`);
    await expect(pane).toHaveCount(1);
    const header = pane.getByTestId("subagent-header");
    await expect(header).toContainText("Subagent of");
    await expect(header).toContainText("session-editor");
    await expect(header).toContainText("Explore");
    await expect(pane.getByTestId("subagent-header-status")).toContainText("completed");
    // The child's own transcript: its brief, then its answer.
    await expect(pane).toContainText("report which ones have no test");
    await expect(pane).toContainText("Three have no test");
  });

  test("the delegation's own tool row opens the same tab, and the header links back", async ({ page }) => {
    await gotoScenario(page, "buddy-subagents-turn-list");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    await page.locator(`[data-testid='tool-subagent-open'][data-session-id='${DONE}']`).click();
    const pane = page.locator(`[data-cadre-subagent-pane][data-session-id='${DONE}']`);
    await expect(pane).toHaveCount(1);
    await pane.getByTestId("subagent-header-parent").click();
    expect(await page.evaluate(() => window.__cadreWorkbench!.activeSessionId())).toBe("session-editor");
  });

  test("no subagent is a sidebar row", async ({ page }) => {
    await gotoScenario(page, "buddy-subagents-turn-list");
    const sidebar = page.getByRole("region", { name: CHAT_LIST });
    await expect(sidebar.getByText("session-editor")).toBeVisible();
    for (const name of ["Map every grammar rule in the parser", "Refactor the parser tests", "Write the migration"]) {
      await expect(sidebar.getByText(name)).toHaveCount(0);
    }
  });
});
