import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { openPluginStore } from "./_plugin-menu.js";
import { gotoScenario } from "./_ready.js";

const FIXTURE = "cadre.panel-fixture";
const CONTRIBUTION = "cadre.panel-fixture.commit";

async function openFixture(page: Page, input: string) {
  await page.evaluate(async ({ pluginId, contributionId, input }) => {
    const modulePath = "/src/workbench/pluginPane.tsx";
    const api = await (await import(modulePath)).registerPluginEditor();
    await api.open({ pluginId, contributionId, input }, "machine-studio", "Fixture commit");
  }, { pluginId: FIXTURE, contributionId: CONTRIBUTION, input });
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
}

async function setKind(page: Page, kind: "editor" | "panelView") {
  await page.evaluate(({ pluginId, contributionId, kind }) =>
    window.__cadreWorkbench!.patchMachinePluginContribution(pluginId, contributionId, { kind }),
  { pluginId: FIXTURE, contributionId: CONTRIBUTION, kind });
}

async function startNativeFixture(page: Page) {
  await gotoScenario(page, "panel-view-native");
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
  await setKind(page, "editor");
  await openFixture(page, "commit:before");
  const frame = page.locator("iframe[title='Fixture commit']");
  const input = frame.contentFrame().locator("[data-cadre-fixture-input]");
  await expect(frame).toBeVisible();
  await expect(input).toHaveAttribute("data-value", "commit:before");
  return { frame, input };
}

async function switchToAssetStudio(page: Page) {
  await openPluginStore(page);
  await page.getByRole("button", { name: "Open 2D Asset Studio", exact: true }).click();
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
  await expect(page.locator("iframe[title='2D Asset Studio']")).toBeVisible();
}

test("a retained native editor preserves an unchanged frame and refreshes changed input on reopen", async ({ page }) => {
  const { frame, input } = await startNativeFixture(page);
  const original = await frame.elementHandle();

  await switchToAssetStudio(page);
  await expect(frame).toHaveCount(1);
  await expect(frame).toBeHidden();
  await openFixture(page, "commit:before");
  await expect(frame).toBeVisible();
  expect(await frame.evaluate((element, old) => element === old, original)).toBe(true);

  await switchToAssetStudio(page);
  await expect(frame).toHaveCount(1);
  await expect(frame).toBeHidden();
  await openFixture(page, "commit:after");
  await expect(frame).toBeVisible();
  await expect(input).toHaveAttribute("data-value", "commit:after");
  expect(await frame.evaluate((element, old) => element !== old, original)).toBe(true);
});

test("a native editor switched to an ordinary frame keeps its latest input", async ({ page }) => {
  const { frame, input } = await startNativeFixture(page);
  await openFixture(page, "commit:after");
  await expect(input).toHaveAttribute("data-value", "commit:after");
  const retained = await frame.elementHandle();

  await setKind(page, "panelView");
  await expect.poll(() => retained?.evaluate((element) => element.isConnected)).toBe(false);
  await expect(frame).toBeVisible();
  await expect(input).toHaveAttribute("data-value", "commit:after");

  await switchToAssetStudio(page);
  await expect(frame).toHaveCount(0);
});
