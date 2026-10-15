/**
 * A plugin frame asking the host to open something (#1103), end to end: a web address through the
 * host's own confirmation, and the plugin's own panel view with an input.
 *
 * The frame is the client-owned panel fixture (`src/scenarios/pluginPanelFixture.ts`), whose
 * buttons post the bridge calls a real plugin would; what the host answered is written back onto the
 * frame's DOM. Which address — if any — reached the browser hop is read off
 * `window.__cadreOpenExternal`, the scenario platform's record of every `openExternal` call: the
 * frame cannot see it, so it is the only observation that distinguishes "opened" from "said it did".
 */
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

const SECTION = "[data-cadre-plugin-section='cadre.panel-fixture:cadre.panel-fixture.commits']";
const ADDRESS = "https://example.com/pulls/7?tab=files";
const CONFIRM = /wants to open a web address/;

/** The section's frame, where the fixture's buttons are. */
function sectionFrame(page: import("@playwright/test").Page) {
  return page.locator(SECTION).locator("iframe").contentFrame();
}

/** Open the Summary card and wait for the fixture's frame to hold its port. */
async function ready(page: import("@playwright/test").Page): Promise<void> {
  await gotoScenario(page, "panel-sections");
  const toggle = page.getByTestId("summary-toggle");
  await expect(toggle).toBeVisible();
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
  await expect(sectionFrame(page).locator("[data-cadre-fixture]")).toHaveAttribute("data-cadre-fixture-ready", "true");
}

async function opened(page: import("@playwright/test").Page): Promise<string[]> {
  return await page.evaluate(() => window.__cadreOpenExternal ?? []);
}

test.describe("a frame opening a web address", () => {
  test("shows the exact destination in the host's dialog, and opens it only on the host's button", async ({ page }) => {
    await ready(page);
    await sectionFrame(page).getByRole("button", { name: "Open link" }).click();

    const dialog = page.getByRole("dialog", { name: CONFIRM });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("Panel Fixture wants to open a web address")).toBeVisible();
    await expect(page.getByTestId("plugin-confirm-destination-host")).toHaveText("example.com");
    await expect(page.getByTestId("plugin-confirm-destination-url")).toHaveText(ADDRESS);
    // The address is decided per call: no standing grant is offered for it.
    await expect(dialog.getByRole("button", { name: "Allow for this chat" })).toHaveCount(0);
    // Nothing has opened while the question is open.
    expect(await opened(page)).toEqual([]);
    await page.screenshot({ path: "screenshots/plugin-open-external-confirm.png" });

    await dialog.getByRole("button", { name: "Open in browser" }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => opened(page)).toEqual([ADDRESS]);
  });

  test("opens nothing when the person declines", async ({ page }) => {
    await ready(page);
    await sectionFrame(page).getByRole("button", { name: "Open link" }).click();
    const dialog = page.getByRole("dialog", { name: CONFIRM });
    await dialog.getByRole("button", { name: "Don't allow" }).click();
    await expect(dialog).toBeHidden();
    // Give a wrongly-wired open the same time the accepting case needs to land, then look.
    await page.waitForTimeout(500);
    expect(await opened(page)).toEqual([]);
  });

  test("refuses a non-web scheme outright, without asking anybody", async ({ page }) => {
    await ready(page);
    await sectionFrame(page).getByRole("button", { name: "Open bad link" }).click();
    const status = sectionFrame(page).locator("[data-cadre-fixture-open-status]");
    await expect(status).toHaveAttribute("data-outcome", "refused");
    await expect(status).toContainText("http or https");
    await expect(page.getByRole("dialog", { name: CONFIRM })).toHaveCount(0);
    expect(await opened(page)).toEqual([]);
  });
});

test.describe("a frame opening its own panel view", () => {
  test("opens the view as a right-panel tab and hands it the input beside its identity", async ({ page }) => {
    await ready(page);
    await sectionFrame(page).getByRole("button", { name: "Open commit view" }).click();
    await expect(sectionFrame(page).locator("[data-cadre-fixture-open-status]")).toHaveAttribute("data-outcome", "ok");

    const view = page.locator("iframe[title='Fixture commit']");
    await expect(view).toHaveCount(1);
    await expect(view).toHaveAttribute("sandbox", "allow-scripts");
    const input = view.contentFrame().locator("[data-cadre-fixture-input]");
    await expect(input).toHaveAttribute("data-value", "commit:abc1234");
    // Its identity is the view's own, bound where the calling section was bound.
    await expect(view.contentFrame().locator("[data-cadre-fixture]")).toHaveAttribute("data-cadre-fixture-contribution", "cadre.panel-fixture.commit");
    await page.screenshot({ path: "screenshots/plugin-open-panel-view.png" });
  });
});
