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

const SECTION = "[data-cadre-plugin-section='cadre.core:cadre.core.summary']";

test("the section is drawn natively by the host, as the built-in Subagents and Goals are", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 1000 });
  await gotoScenario(page, "session-core-summary");
  await openSummaryCard(page);
  const section = page.locator(SECTION);
  await expect(section).toBeVisible();
  const panel = section.locator("[data-cadre-native-panel]");
  // The group, titled from the host's own catalog and carrying the refresh control.
  await expect(panel.getByRole("button", { name: "Core" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Refresh" })).toBeVisible();

  // The plan as the Goals list draws it: the count beside the title, two finished goals struck
  // through, and exactly one current step, announced as such.
  const goals = panel.locator("[data-panel-flat-section]").filter({ hasText: "Goals" });
  await expect(goals.locator("[data-panel-badge]")).toHaveText("2/5");
  await expect(goals.locator("[data-panel-emphasis='struck']")).toHaveCount(2);
  await expect(goals.locator("[data-panel-emphasis='struck'] .line-through")).toHaveCount(2);
  await expect(goals.locator("li[aria-current='step']")).toHaveCount(1);
  await expect(goals.locator("[data-panel-emphasis='highlight']")).toHaveText(/Build the card/);

  // And the subagents the session's transcript recorded.
  const subagents = panel.locator("[data-panel-flat-section]").filter({ hasText: "Subagents" });
  await expect(subagents.getByTestId("plugin-panel-row").first()).toBeVisible();

  // Nothing is drawn by the frame itself: the host's components are the whole section.
  const frame = page.frameLocator("[data-cadre-plugin-section-body] iframe");
  await expect(frame.locator("[data-testid='core-plan-item']")).toHaveCount(0);
});

test("the section is in the card's own type, not a frame's", async ({ page }) => {
  /*
    The defect this rewrite fixed: the frame drew with its own stylesheet, so the section's text was
    the browser's default serif on a box of its own. Drawn by the host, a goal's text is set in the
    same font as a built-in section's row beside it.
  */
  await page.setViewportSize({ width: 1200, height: 1000 });
  await gotoScenario(page, "session-core-summary");
  await openSummaryCard(page);
  const goal = page.locator(SECTION).locator("[data-panel-emphasis='highlight']");
  await expect(goal).toBeVisible();
  const builtIn = page.getByTestId("summary-plan-item").first();
  await expect(builtIn).toBeVisible();
  const [plugin, host] = await Promise.all([goal, builtIn].map((locator) => locator.evaluate((el) => getComputedStyle(el).fontFamily)));
  expect(plugin).toBe(host);
});
