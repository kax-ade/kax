/**
 * The plugin widget layer, end to end: the Desktop Pet's `widget` contribution floating over the
 * workbench in a sandboxed frame that actually rendered its sprite, hidden and shown again from the
 * session header's plugins menu, and gone the instant its plugin is uninstalled.
 *
 * The pet is an `app`-level plugin (spec §3): it is offered by the app-wide *installed* set alone,
 * so a machine going offline, or the plugin being turned off on a machine, must not touch it.
 *
 * As with `plugin-editor.spec.ts`, the frame is the assertion that matters: a box existing and a
 * frame being granted are two decisions, and only the second proves the roster, the bundle and the
 * bridge handshake all said yes.
 */
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

const WIDGET = "[data-cadre-plugin-widget='cadre.desktop-pet:cadre.desktop-pet.widget']";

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

    /*
      The frame is opaque to hit-testing, so the box may be no taller than what the pet draws. The
      scenario's pet is idle, which says nothing, so the box is the sprite stage alone -- and the
      transcript directly above the sprite is the page's, not the frame's. Same check as Send: the
      point is the *host's* `elementFromPoint`, which is what a real click consults.
    */
    const box = await widget(page).boundingBox();
    expect(box!.height).toBe(160);
    expect(await page.evaluate(([x, y]) => {
      const hit = document.elementFromPoint(x, y);
      return hit !== null && hit.tagName !== "IFRAME" && !hit.closest("[data-cadre-plugin-widget]");
    }, [box!.x + box!.width / 2, box!.y - 30] as const)).toBe(true);

    await page.setViewportSize({ width: 600, height: 320 });
    await expect(widget(page)).toHaveCount(0);
  });

  test("grows the box for a speech bubble, and only then", async ({ page }) => {
    await openScenario(page);
    const frame = widget(page).locator("iframe");
    const pet = frame.contentFrame().getByTestId("desktop-pet");
    await expect(pet).toHaveAttribute("data-pet-mood", "idle");
    await expect.poll(async () => (await widget(page).boundingBox())!.height).toBe(160);

    // The session errors: the pet has something to say, the bubble shows, and the box grows with it
    // -- by the bubble's height, not to the fixed maximum.
    await page.evaluate(() => {
      const summary = { ...window.__cadreWorkbench!.session("session-editor")!, status: "error" as const };
      window.__cadreScenario!.emit({ type: "session.lifecycle", sessionId: "session-editor", change: "error", summary });
    });
    await expect(pet).toHaveAttribute("data-pet-mood", "error");
    await expect.poll(async () => (await widget(page).boundingBox())!.height, { timeout: 5_000 }).toBeGreaterThan(160);
    const grown = (await widget(page).boundingBox())!.height;
    expect(grown).toBeLessThanOrEqual(236);
    const bubble = await frame.contentFrame().locator(".bubble").boundingBox();
    expect(grown).toBe(160 + Math.ceil(bubble!.height) + 6); // the bubble plus its 6px margin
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

  test("uninstalling the plugin removes the widget and its menu entry", async ({ page }) => {
    await openScenario(page);
    await expect(widget(page)).toHaveCount(1);
    await page.evaluate(() => window.__cadreWorkbench!.setPluginInstalled("cadre.desktop-pet", false));
    await expect(widget(page)).toHaveCount(0);
    await page.getByRole("button", { name: "Plugins", exact: true }).click();
    await expect(page.getByRole("menuitemcheckbox", { name: "Desktop Pet", exact: true })).toHaveCount(0);
  });

  test("an app-level widget needs no daemon: it stays through the machine going offline and its roster switch turning off", async ({ page }) => {
    await openScenario(page);
    await expect(widget(page)).toHaveCount(1);
    await page.evaluate(() => window.__cadreWorkbench!.setMachinePluginEnabled("cadre.desktop-pet", false));
    await page.evaluate(() => window.__cadreWorkbench!.setMachineOnline(false));
    // A frame still alive after both is the proof: neither the roster nor the machine was consulted.
    await expect(widget(page)).toHaveCount(1);
    await expect(widget(page).locator("iframe").contentFrame().getByTestId("desktop-pet")).toBeVisible();
    await page.getByRole("button", { name: "Plugins", exact: true }).click();
    await expect(page.getByRole("menuitemcheckbox", { name: "Desktop Pet", exact: true })).toHaveAttribute("aria-checked", "true");
  });
});
