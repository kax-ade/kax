/**
 * The UI Studio editor tab over the scenario fixture: opened from the session header's plugins
 * menu beside Asset Studio's item, granted a frame with the least sandbox, and rendering the
 * upstream design client against the in-page answers -- the whole chain from menu click to the
 * project the upstream view discovered, with no daemon.
 *
 * What only a real browser shows here: the second inline script (the upstream client) registered
 * through the module loader the first installed, the bridge handshake transferred a port, every
 * answer crossed back as bytes and was decoded into the upstream's `RpcResult`, and the view drew
 * the project. `uiStudioBridge.test.ts` owns the allowlist and the carriers.
 */
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { openUiStudio } from "./_plugin-menu.js";
import { gotoScenario } from "./_ready";
import { UI_STUDIO_FIXTURE_PROJECT_ID, UI_STUDIO_FIXTURE_PROJECT_NAME } from "../src/scenarios/studioFixtureIds.js";

// Wide enough that buddy mode splits the two groups side by side, which is what these cases assert:
// below a 1448px editor area the right group stacks above the chat (`BUDDY_STACK_BELOW_PX`).
test.use({ viewport: { width: 1920, height: 800 } });

function pluginFrames(page: Page): Locator {
  return page.locator("[data-cadre-plugin-pane] iframe");
}

test.describe("UI Studio editor tab", () => {
  test("opens from the plugins menu and renders the discovered project through the fixture", async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("pageerror", (error) => consoleErrors.push(error.message));

    await gotoScenario(page, "buddy-ui-studio-pane");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    await openUiStudio(page);
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const layout = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(layout).toHaveLength(2);
    expect(layout[1]!.typeIds).toContain("cadre.pluginEditor");
    await expect(pluginFrames(page)).toHaveCount(1);
    // Scripts only: UI Studio downloads nothing, so it is not granted `allow-downloads`.
    await expect(pluginFrames(page)).toHaveAttribute("sandbox", "allow-scripts");
    await expect(pluginFrames(page)).toHaveAttribute("title", "UI Studio");
    await expect(page.locator("[data-workbench-problem]")).toHaveCount(0);

    const view = pluginFrames(page).contentFrame().locator(".gac-root");
    await expect(view).toBeVisible();
    // `project.discover` answered one project, so the upstream selected it: its project picker holds
    // that one option (an `<option>` is never "visible" to Playwright, so the count is the assertion),
    // and the scene picker defaults to the game's main scene, including a runtime-built scene.
    await expect(view.locator(`option[value="${UI_STUDIO_FIXTURE_PROJECT_ID}"]`)).toHaveText(UI_STUDIO_FIXTURE_PROJECT_NAME);
    const scenes = view.getByRole("combobox", { name: "Scene to open" });
    await expect(scenes).toHaveValue("res://main.tscn");
    await expect(view.getByRole("button", { name: "Capture layout", exact: true })).toBeDisabled();
    await scenes.selectOption("res://ui/hud.tscn");
    await expect(view.getByRole("button", { name: "Import", exact: true })).toBeEnabled();
    // The recommendations the fixture answered `design.suggest` with.
    await expect(view.getByRole("heading", { name: "Gameplay HUD" })).toBeVisible();
    await expect(view.getByRole("heading", { name: "Chest Reward Popup" })).toBeVisible();
    await expect(view.getByText("The Asset Canvas host is out of date")).toHaveCount(0);

    // The calls the upstream made on mount reached the fixture in the order its effects run.
    const calls = await page.evaluate(() => window.__cadreUiStudioFixture!.calls);
    expect(calls.slice(0, 2).sort()).toEqual(["project.discover", "status"]);
    expect(calls).toContain("design.suggest");
    expect(calls).toContain("asset.list");

    expect(consoleErrors.filter((text) => /CORS|blocked|local resource|Content Security Policy/i.test(text))).toEqual([]);
  });
});
