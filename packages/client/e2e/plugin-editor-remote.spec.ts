/**
 * Asset Studio for a session on a **remote** machine, end to end in the workbench: the session's
 * machine is one a relay lists, not this box, and the plugin system used to stop at exactly that
 * line -- no Plugins menu, no pane, a Plugin Store that said "switch to Local".
 *
 * What only a real workbench can show is the same thing `plugin-editor.spec.ts` shows for a local
 * session, so the assertions are its: the tab lands in buddy mode's right group beside the open
 * file rather than in a third column, exactly one sandboxed frame loads, and the page reports no
 * problem. Plus the one fact that distinguishes remote from local -- every call the frame made was
 * addressed to *that* machine, which is what the daemon over there answers under this viewer's role.
 *
 * Its own file, small on purpose: CI shards by file.
 */
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { openAssetStudio } from "./_plugin-menu.js";
import { gotoScenario } from "./_ready";

// Wide enough that buddy mode splits the two groups side by side, which is what these cases assert:
// below a 1448px editor area the right group stacks above the chat (`BUDDY_STACK_BELOW_PX`).
test.use({ viewport: { width: 1920, height: 800 } });

function pluginFrames(page: Page): Locator {
  return page.locator("[data-cadre-plugin-pane] iframe");
}

test("opens Asset Studio for a remote session in the right group, addressing every call to its machine", async ({ page }) => {
  await gotoScenario(page, "buddy-plugin-pane-remote");
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

  // A relay context with no local machine: what a person driving a shared machine sees.
  const before = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
  expect(before).toHaveLength(2);
  expect(before[0]!.typeIds).toEqual(["cadre.sessionEditor"]);
  expect(before[1]!.typeIds).not.toContain("cadre.pluginEditor");

  await openAssetStudio(page);
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

  // The right group, not a third column -- the same placement a local session gets.
  const layout = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
  expect(layout).toHaveLength(2);
  expect(layout[0]!.typeIds).toEqual(["cadre.sessionEditor"]);
  expect(layout[1]!.typeIds).toContain("cadre.pluginEditor");
  expect(layout[1]!.typeIds).toHaveLength(2);
  await expect(pluginFrames(page)).toHaveCount(1);
  await expect(pluginFrames(page)).toHaveAttribute("sandbox", "allow-scripts allow-downloads");
  await expect(page.locator("[data-workbench-problem]")).toHaveCount(0);

  // The studio asked its daemon for the project -- and asked the *remote* machine's, by name: every
  // call the pane's bridge identity carried named that machine and no other.
  await expect.poll(async () => page.evaluate(() => window.__cadreAssetStudioFixture!.calls.length)).toBeGreaterThan(0);
  const machines = await page.evaluate(() => [...new Set(window.__cadreAssetStudioFixture!.machines)]);
  expect(machines).toEqual(["machine-studio"]);
});
