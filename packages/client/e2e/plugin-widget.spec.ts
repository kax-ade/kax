/**
 * The plugin widget layer, end to end: the Desktop Pet's `widget` contribution floating over the
 * workbench in a sandboxed frame that actually rendered its sprite, hidden and shown again from the
 * session header's plugins menu, and gone the instant its plugin is disabled.
 *
 * As with `plugin-editor.spec.ts`, the frame is the assertion that matters: a box existing and a
 * frame being granted are two decisions, and only the second proves the roster, the bundle and the
 * bridge handshake all said yes.
 */
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

const WIDGET = "[data-cadre-plugin-widget='desktop-pet:desktop-pet.widget']";

function widget(page: Page): Locator {
  return page.locator(WIDGET);
}

async function openScenario(page: Page): Promise<void> {
  await gotoScenario(page, "buddy-desktop-pet");
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
}

test.describe("plugin widget", () => {
  test("floats the enabled widget in a sandboxed frame that decoded its sprite and heard from the host", async ({ page }) => {
    await openScenario(page);
    await expect(widget(page)).toHaveCount(1);
    const frame = widget(page).locator("iframe");
    await expect(frame).toHaveCount(1);
    // Scripts only: a widget that reads state and moves itself has no business saving files.
    await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    expect(await frame.getAttribute("src")).toBeNull();

    const pet = frame.contentFrame().getByTestId("desktop-pet");
    await expect(pet).toBeVisible();
    // The sheet is a `data:` URL inlined into the frame document; a refused image would leave the
    // element laid out and "visible" with nothing drawn in it.
    await expect(pet).toHaveAttribute("data-pet-ready", "1");
    // Set only once `pet.state` has been answered over the bridge: the whole chain, in one attribute.
    await expect(pet).toHaveAttribute("data-pet-mood", /^(idle|sleeping|working|thinking|waiting|error)$/);
    await expect(pet).toHaveAttribute("data-pet-pose", /^\d+$/);

    const send = page.getByRole("button", { name: "Send message" });
    expect(await send.evaluate((button) => {
      const box = button.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return hit === button || button.contains(hit);
    })).toBe(true);

    await page.setViewportSize({ width: 600, height: 320 });
    await expect(widget(page)).toHaveCount(0);
  });

  test("the plugins menu lists the widget as a checkbox that hides it and shows it again", async ({ page }) => {
    await openScenario(page);
    await expect(widget(page)).toHaveCount(1);

    await page.getByRole("button", { name: "Plugins", exact: true }).click();
    const toggle = page.getByRole("menuitemcheckbox", { name: "Desktop Pet", exact: true });
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await toggle.click();
    await expect(widget(page)).toHaveCount(0);

    await page.getByRole("button", { name: "Plugins", exact: true }).click();
    await expect(page.getByRole("menuitemcheckbox", { name: "Desktop Pet", exact: true })).toHaveAttribute("aria-checked", "false");
    await page.getByRole("menuitemcheckbox", { name: "Desktop Pet", exact: true }).click();
    await expect(widget(page)).toHaveCount(1);
    await expect(widget(page).locator("iframe").contentFrame().getByTestId("desktop-pet")).toBeVisible();
  });

  test("disabling the plugin removes the widget and its menu entry", async ({ page }) => {
    await openScenario(page);
    await expect(widget(page)).toHaveCount(1);
    await page.evaluate(() => window.__cadreWorkbench!.setMachinePluginEnabled("desktop-pet", false));
    await expect(widget(page)).toHaveCount(0);
    await page.getByRole("button", { name: "Plugins", exact: true }).click();
    await expect(page.getByRole("menuitemcheckbox", { name: "Desktop Pet", exact: true })).toHaveCount(0);
  });
});
