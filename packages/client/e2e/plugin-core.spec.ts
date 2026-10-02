import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { openSummaryCard } from "./_summary.js";

/**
 * `cadre.core`'s section, end to end through the real host.
 *
 * # What this covers that the plugin's own suite cannot
 *
 * `model.test.ts` and `view.test.ts` in the plugin repository drive the frame against a **fake
 * bridge**, which is the right way to test the panel's own rules and the wrong way to test that the
 * host answers it. This spec runs the other half: a real `plugin.data.*` seam over a real store, a
 * real sandboxed iframe, and the section drawn by the real card — the path `cadre.git-panel` shipped
 * without anyone looking at (#1103's "no screenshot or e2e harness exists for a section that reads
 * `plugin.data.*`", which the scenario this drives now closes).
 *
 * **Every assertion inside the frame goes through `frameLocator`.** A section is an opaque-origin
 * iframe, so a top-level locator cannot see its content at all: an assertion written against the
 * page would pass on the host's chrome while the frame showed nothing, which is exactly the failure
 * a spec like this exists to prevent.
 */

const SECTION = "[data-cadre-plugin-section='cadre.core:cadre.core.summary']";

test("the section renders the harness's own surfaces from real plugin data", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 1000 });
  await gotoScenario(page, "session-core-summary");
  await openSummaryCard(page);
  await expect(page.locator(SECTION)).toBeVisible();
  // The host draws the title row, from the manifest's own literal — not from the frame.
  await expect(page.locator(SECTION)).toContainText("Core");

  const body = page.frameLocator("[data-cadre-plugin-section-body] iframe");
  // The plan, with the card's checklist shape: a progress count, the current entry marked
  // `aria-current`, and finished ones distinguishable from pending.
  await expect(body.locator("[data-testid='core-plan-item']")).toHaveCount(5);
  await expect(body.locator(".core-plan-current")).toHaveCount(1);
  await expect(body.locator(".core-plan-current")).toHaveAttribute("aria-current", "step");
  await expect(body.locator(".core-plan-done")).toHaveCount(2);
  // And the subagents: the delegations the session's transcript recorded.
  await expect(body.locator("[data-testid='core-subagent']").first()).toBeVisible();
});

test("the section carries no palette of its own, so it follows the host's theme", async ({ page }) => {
  /*
    The theme contract, asserted the way it can be: the frame paints with the **host's** resolved
    token values, which `followHostTheme` writes onto the frame's document. A frame with a hard-coded
    palette is the defect the contract exists to fix, and the check is that the two modes differ --
    a frame that ignored the push would render identically in both.
  */
  const colours: string[] = [];
  for (const mode of ["light", "dark"] as const) {
    await page.setViewportSize({ width: 1200, height: 1000 });
    await gotoScenario(page, "session-core-summary", { query: { mode } });
    await openSummaryCard(page);
    const body = page.frameLocator("[data-cadre-plugin-section-body] iframe");
    await expect(body.locator("[data-testid='core-plan-item']").first()).toBeVisible();
    colours.push(await body.locator("[data-testid='core']").evaluate((el) => getComputedStyle(el).color));
  }
  expect(colours[0]).not.toBe(colours[1]);
});
