/**
 * The Summary card's remembered state, in a real browser (#1077).
 *
 * The unit tests hold the rules - which rows each state draws, what the counts say - but the two
 * claims the owner actually made are about **time**: a fold that survives the card closing and
 * reopening, and a Subagents state that survives a reload. Both are properties of the document on
 * disk rather than of a render, so they are asserted here, once, where a restart is a real one.
 *
 * Split into its own small file for the reason CLAUDE.md gives: CI shards by file, and a spec that
 * shares a stored layout across its cases has to be `serial`.
 */

import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

const card = "[data-testid='summary-card']";
const toggle = "[data-testid='summary-toggle']";

test.describe.serial("the card's sections", () => {
  test("keeps a fold through the card closing and reopening", async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await gotoScenario(page, "session-summary-card-wide");
    await expect(page.locator(card)).toBeVisible();

    const plan = page.locator(`${card} [data-summary-section='plan']`);
    await expect(plan).not.toHaveAttribute("data-folded", "");
    await page.locator(`${card} [data-summary-section='plan'] [data-testid='summary-section-toggle']`).click();
    await expect(plan).toHaveAttribute("data-folded", "");
    // The section's own body is gone, and it is the only one that went.
    await expect(page.locator(`${card} [data-testid='summary-plan']`)).toHaveCount(0);
    await expect(page.locator(`${card} [data-summary-section='outputs']`)).not.toHaveAttribute("data-folded", "");

    await page.locator("[data-testid='summary-close']").click();
    await expect(page.locator(card)).toHaveCount(0);
    await page.locator(toggle).click();
    await expect(page.locator(card)).toBeVisible();
    // The bug the owner reported: this used to come back open.
    await expect(page.locator(`${card} [data-summary-section='plan']`)).toHaveAttribute("data-folded", "");
  });

  test("keeps a fold through a real reload, and writes it only when pressed", async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await gotoScenario(page, "session-summary-card-wide");
    const outputs = `${card} [data-summary-section='outputs']`;
    await page.locator(`${outputs} [data-testid='summary-section-toggle']`).click();
    await expect(page.locator(outputs)).toHaveAttribute("data-folded", "");

    await page.reload();
    await expect(page.locator(card)).toBeVisible();
    await expect(page.locator(outputs)).toHaveAttribute("data-folded", "");
    // And the neighbouring section, untouched, is still open - the document holds a choice, not a
    // snapshot of every section's state.
    await expect(page.locator(`${card} [data-summary-section='plan']`)).not.toHaveAttribute("data-folded", "");

    // Unfolding withdraws the entry rather than storing `false`.
    await page.locator(`${outputs} [data-testid='summary-section-toggle']`).click();
    await page.reload();
    await expect(page.locator(card)).toBeVisible();
    const written = await page.evaluate(() => localStorage.getItem("cadre.settings") ?? "{}");
    expect(JSON.parse(written).summaryCardSections ?? {}).toEqual({});
  });
});

test.describe.serial("the Subagents section's three states", () => {
  const rows = (page: import("@playwright/test").Page) => page.locator("[data-testid='summary-subagent']");

  test("pages five running agents, then all of them, then every agent the session ran", async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await gotoScenario(page, "session-subagents-three-states");
    await expect(page.locator(card)).toBeVisible();

    // State one: five of the seven running agents, and a control that names the other two.
    await expect(rows(page)).toHaveCount(5);
    const moreRunning = page.getByTestId("summary-subagents-more-running");
    await expect(moreRunning).toHaveText("2 more running agents");
    await expect(page.getByTestId("summary-subagents-more-done")).toHaveCount(0);

    // State two: every running agent (7), plus the first page of the completed ones (5 of 12), so
    // the completed control names the other seven.
    await moreRunning.click();
    await expect(rows(page)).toHaveCount(12);
    await expect(page.getByTestId("summary-subagents-more-done")).toHaveText("7 more completed agents");

    // State three: all 19, held by the **card's own** scroll region - `docs/design-system.md`
    // allows no second one inside the card, since a nested box catches the wheel and fights the
    // first. That region is the whole bound: there is no row cap, so the two controls' counts
    // cannot promise rows the list would refuse to draw.
    await page.getByTestId("summary-subagents-more-done").click();
    await expect(rows(page)).toHaveCount(19);
    await expect(page.getByTestId("summary-subagents-more-running")).toHaveCount(0);
    await expect(page.getByTestId("summary-subagents-more-done")).toHaveCount(0);
    await expect(page.locator("[data-testid='summary-scroll-region']")).toHaveCount(0);
  });

  test("keeps the state through a reload", async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await gotoScenario(page, "session-subagents-three-states");
    await page.getByTestId("summary-subagents-more-running").click();
    await expect(rows(page)).toHaveCount(12);

    await page.reload();
    await expect(page.locator(card)).toBeVisible();
    // Still unfolded past the first page: the state is in the document, not in the component.
    await expect(rows(page)).toHaveCount(12);
  });
});
