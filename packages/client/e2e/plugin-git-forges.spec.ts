import { expect, test } from "@playwright/test";
import { gotoScenario } from "./_ready.js";

/*
  Git is the owner of the panel and of the `reviewRequests` point; GitHub and GitLab are plugins
  that contribute to it through the host's broker. The PR row below comes from the GitHub plugin's
  contribution, not from the base daemon's `vcs.remote`, which this scenario never answers.
*/
test("forge plugins contribute review requests to the Git panel through the host broker", async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 1000 });
  await gotoScenario(page, "plugin-git-panel-forges");
  const panel = page.locator("[data-cadre-plugin-section='cadre.git-panel:cadre.git-panel.summary'] [data-cadre-native-panel]");
  const row = panel.locator("[data-panel-row^='pr:']");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Summary card: goals, subagents and git");
  await expect(row).toContainText("Opened by this session, open now");
  await expect(panel.getByText("Pull requests", { exact: true })).toBeVisible();
  // Both forges were asked; GitLab does not apply to this origin and contributes no row.
  await expect.poll(() => page.evaluate(() => [...new Set((window as unknown as { __cadreForgeCalls?: string[] }).__cadreForgeCalls ?? [])].sort())).toEqual(["cadre.github", "cadre.gitlab"]);
  expect(await page.evaluate(() => (window as unknown as { __cadreVcsRemoteReads?: number }).__cadreVcsRemoteReads ?? 0)).toBe(0);
  await row.click();
  await expect.poll(() => page.evaluate(() => window.__cadreOpenExternal)).toContain("https://github.com/AlayaGear/gear-cadre/pull/1061");
});
