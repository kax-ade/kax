/**
 * The Plugin Store's two enablement layers (spec §3, D5): an app-wide *installed* set over the
 * per-machine *enabled* bit the daemon holds.
 *
 * One click on Install must yield a working plugin -- so for a plugin a machine has a say in, it
 * also turns the plugin on there -- and only then does the second control appear, the per-machine
 * switch. Uninstall is app-only: the machine's bit is left as it was. An app-level plugin (the pet,
 * a theme) has no machine row at all, because no daemon has a part in it.
 */
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

const MACHINE = "Studio Workstation";

function card(page: Page, name: string): Locator {
  return page.getByRole("list", { name: "Plugin Store", exact: true }).getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });
}

test.describe("plugin store layers", () => {
  test("Install is one click: the app layer and this machine's bit land together, then the machine switch turns it off alone", async ({ page }) => {
    await gotoScenario(page, "plugin-store-disabled");
    const studio = card(page, "2D Asset Studio");
    await expect(studio.getByRole("button", { name: "Install 2D Asset Studio" })).toBeVisible();
    // Before Install there is no machine switch: the second layer only exists for an installed plugin.
    await expect(studio.getByRole("button", { name: `Turn 2D Asset Studio on for ${MACHINE}` })).toHaveCount(0);

    await studio.getByRole("button", { name: "Install 2D Asset Studio" }).click();
    await expect(studio.getByRole("button", { name: "Uninstall 2D Asset Studio" })).toBeVisible();
    const onSwitch = studio.getByRole("button", { name: `Turn 2D Asset Studio off for ${MACHINE}` });
    await expect(onSwitch).toBeVisible();
    await expect(onSwitch).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("region", { name: "Installed plugins", exact: true }).getByRole("button", { name: "2D Asset Studio, installed. View details" })).toBeVisible();

    // The machine switch touches the machine only: still installed, off here.
    await onSwitch.click();
    const offSwitch = studio.getByRole("button", { name: `Turn 2D Asset Studio on for ${MACHINE}` });
    await expect(offSwitch).toBeVisible();
    await expect(offSwitch).toHaveAttribute("aria-pressed", "false");
    await expect(studio.getByRole("button", { name: "Uninstall 2D Asset Studio" })).toBeVisible();

    // Uninstall touches the app layer only: the switch goes with it, and Install is offered again.
    await studio.getByRole("button", { name: "Uninstall 2D Asset Studio" }).click();
    await expect(studio.getByRole("button", { name: "Install 2D Asset Studio" })).toBeVisible();
    await expect(studio.getByRole("button", { name: `Turn 2D Asset Studio on for ${MACHINE}` })).toHaveCount(0);
  });

  test("an app-level plugin installs with no machine row", async ({ page }) => {
    await gotoScenario(page, "plugin-store-disabled");
    const pet = card(page, "Desktop Pet");
    await pet.getByRole("button", { name: "Install Desktop Pet" }).click();
    await expect(pet.getByRole("button", { name: "Uninstall Desktop Pet" })).toBeVisible();
    await expect(pet.getByRole("button", { name: new RegExp(`Turn Desktop Pet (on|off) for ${MACHINE}`) })).toHaveCount(0);
  });
});
