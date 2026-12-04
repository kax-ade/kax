/**
 * #1035: a subagent opens in its own tab from the delegation's tool row, its tab says whose subagent
 * it is and shows the child's own transcript, and a subagent never becomes a sidebar row of its own.
 *
 * `serial`: every case opens editors into one persisted buddy layout (see `subagents.spec.ts`).
 */

import { expect, test } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { gotoScenario } from "./_ready.js";

const DONE = "agent-c0ffee5eed0000001";
const CHAT_LIST = "chats";

async function openDelegation(page: Page) {
  await gotoScenario(page, "buddy-subagents-turn-list");
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
  const round = page.locator(".cadre-session-pane[data-session-id='session-editor'] [data-round]").filter({
    has: page.locator("[data-round-prompt]").getByText("Review the sidebar layout.", { exact: true }),
  });
  const roundToggle = round.locator("[data-round-header] button");
  if (await roundToggle.getAttribute("aria-expanded") === "false") await roundToggle.click();
  const group = round.locator('[data-tool-run="toolu_sub_a"]');
  const groupToggle = group.locator(":scope > button");
  if (await groupToggle.getAttribute("aria-expanded") === "false") await groupToggle.click();
  await group.locator(`[data-testid='tool-subagent-open'][data-session-id='${DONE}']`).click();
  return page.locator(`[data-cadre-subagent-pane][data-session-id='${DONE}']`);
}

test.describe.serial("subagents open in a panel", () => {
  test("the delegation's own tool row opens that subagent beside the chat", async ({ page }) => {
    const pane = await openDelegation(page);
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

  test("the header links back to the parent chat", async ({ page }) => {
    const pane = await openDelegation(page);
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
