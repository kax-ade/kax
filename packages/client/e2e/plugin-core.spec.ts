import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { openSummaryCard } from "./_summary.js";

/**
 * `cadre.core`'s section, end to end through the real host.
 *
 * # What this covers that the plugin's own suite cannot
 *
 * `native.test.ts` in the plugin repository checks the document the section publishes against the
 * host's schema, with a fake bridge. This spec runs the other half: a real `plugin.data.*` seam over
 * a real store, a real sandboxed frame publishing over the real bridge, and the **host** drawing that
 * document with the built-in sections' own components -- the way `cadre.git-panel` is drawn.
 *
 * So every assertion here is against the host's DOM, not the frame's: the frame draws nothing
 * itself unless the host refuses the document, which this host does not.
 */

const CORE_GROUP = "[data-summary-group='core']";
const PLUGIN_SECTION = "[data-cadre-plugin-section='cadre.core:cadre.core.summary']";

test("the Core summary group is drawn natively by the host without a duplicate plugin iframe", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 1000 });
  await gotoScenario(page, "session-core-summary");
  await openSummaryCard(page);
  const group = page.locator(CORE_GROUP);
  await expect(group).toBeVisible();
  await expect(page.locator(PLUGIN_SECTION)).toHaveCount(0);
  await expect(group.getByRole("button", { name: "Core" })).toBeVisible();

  const plan = group.locator("[data-summary-section='plan']");
  await expect(plan).toContainText("2/5");
  await expect(plan.getByTestId("summary-plan-item")).toHaveCount(5);
  await expect(plan.locator(".line-through")).toHaveCount(2);
  await expect(plan.locator("li[aria-current='step']")).toHaveCount(1);
  await expect(plan.locator("li[aria-current='step']")).toContainText(/Build the card/);

  const subagents = group.locator("[data-summary-section='subagents']");
  await expect(subagents).toBeVisible();
  await expect(subagents.locator("li").first()).toBeVisible();
});

test("the Core summary items are in the card's own type, not a frame's", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 1000 });
  await gotoScenario(page, "session-core-summary");
  await openSummaryCard(page);
  const group = page.locator(CORE_GROUP);
  const goal = group.locator("li[aria-current='step']");
  await expect(goal).toBeVisible();
  const [itemFont, groupFont] = await Promise.all([goal, group].map((locator) => locator.evaluate((el) => getComputedStyle(el).fontFamily)));
  expect(itemFont).toBe(groupFont);
});
