import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * `cadre.perforce`'s section, end to end through the real host.
 *
 * The plugin's own suite checks the document it publishes and the service it calls. This spec runs
 * the half between them: the real sandboxed frame calling its service through the real bridge's
 * service forward (here answered by `scenarios/perforceFixture.ts`), unwrapping the daemon's
 * envelope, and the **host** drawing the document with its own components and catalog strings.
 *
 * The click test is the one the section exists for: a chat's changelist is changed from the panel,
 * and the panel follows.
 */

const SECTION = "[data-cadre-plugin-section='cadre.perforce:cadre.perforce.summary']";

test.describe.serial("the Perforce section", () => {
  test("draws this chat's changelist and the client's others, in the host's strings", async ({ page }) => {
    // The Summary card sits beside the chat only past its breakpoint.
    await page.setViewportSize({ width: 1900, height: 1100 });
    await gotoScenario(page, "plugin-perforce-workbench");
    const section = page.locator(SECTION);
    await expect(section.getByText("//Game/main")).toBeVisible();
    // Strings come from the catalog: a key the catalog lacked would draw as `summary.perforce.*`.
    await expect(section).not.toContainText("summary.perforce.");
    // The title and its badge are drawn as one heading, "Changelist 4792".
    const bound = section.locator("[data-panel-flat-section]").filter({ hasText: "Changelist" }).first();
    await expect(bound.locator("[data-panel-badge]")).toHaveText("4792");
    const rows = section.getByTestId("plugin-panel-row");
    await expect(rows.filter({ hasText: "AS_WalkLoop" })).toContainText("locked");
    await expect(rows.filter({ hasText: "build_guard.py" })).toContainText("delete");
    await expect(section.getByText("Other changelists")).toBeVisible();
    await expect(rows.filter({ hasText: "fix(build)" })).toContainText("shelved");
  });

  test("a click on another changelist binds this chat to it", async ({ page }) => {
    await page.setViewportSize({ width: 1900, height: 1100 });
    await gotoScenario(page, "plugin-perforce-workbench");
    const section = page.locator(SECTION);
    await expect(section.locator("[data-panel-badge]").first()).toHaveText("4792");
    await section.getByTestId("plugin-panel-row").filter({ hasText: "hero locomotion" }).click();
    // Rebound: the badge moves, 4787 holds nothing, and 4792 is now offered as another changelist.
    await expect(section.locator("[data-panel-badge]").first()).toHaveText("4787");
    await expect(section.getByText("Nothing open in this changelist")).toBeVisible();
    await expect(section.getByTestId("plugin-panel-row").filter({ hasText: "GAME-379" })).toBeVisible();
  });
});
