/**
 * The Zero theme plugin, end to end: a `theme` contribution from an enabled plugin becomes the
 * window's theme, paints its tokens onto `<html>`, and the pop surface style reaches a real button
 * as a slim 1px border and a hard offset shadow. Uninstalling the plugin drops the window back to a
 * built-in without touching the saved choice, and installing it again restores the look. A theme is
 * an `app`-level contribution (spec §3): the app-wide *installed* set alone offers it, so neither a
 * machine's roster switch nor the machine going offline may take it away.
 *
 * Computed styles rather than the inline variables alone, as `palette-alpha.spec.ts` does: a token
 * written to `<html>` proves the resolver ran, and only `getComputedStyle` on a button proves the
 * `.surface-pop` rule and its `data-surface` gate agreed with it.
 */
import type { Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

const ZERO_LIGHT_BG = "#f0eee9";

async function rootVar(page: Page, name: string): Promise<string> {
  return page.evaluate((n) => document.documentElement.style.getPropertyValue(n), name);
}

async function rootSurface(page: Page): Promise<string | undefined> {
  return page.evaluate(() => document.documentElement.dataset.surface);
}

/** Inspect a real shared Button without invoking its reset command. */
async function settingsPopButton(page: Page) {
  await page.getByRole("button", { name: "open settings", exact: true }).click();
  await page.getByRole("button", { name: "Keybindings", exact: true }).click();
  return page.getByRole("button", { name: "Reset to defaults", exact: true });
}

test.describe("plugin theme", () => {
  test("an enabled theme plugin paints its tokens and the pop surface reaches a real button", async ({ page }) => {
    await gotoScenario(page, "buddy-zero-theme");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    expect(await rootVar(page, "--background")).toBe(ZERO_LIGHT_BG);
    expect(await rootVar(page, "--shadow-pop")).toBe("4px 4px 0 0 var(--border)");
    expect(await rootVar(page, "--surface-border-width")).toBe("2px");
    expect(await rootSurface(page)).toBe("pop");

    const button = await settingsPopButton(page);
    await expect(button).toHaveCount(1);
    const paint = await button.evaluate((el) => {
      const s = getComputedStyle(el);
      return { border: s.borderTopWidth, shadow: s.boxShadow };
    });
    expect(paint.border).toBe("1px");
    // `rgb(26, 26, 26) 4px 4px 0px 0px` -- the ink border colour, offset, no blur, no spread.
    expect(paint.shadow).toMatch(/rgb\(26, 26, 26\) 4px 4px 0(px)? 0(px)?/);

    /*
      The theme's type, asserted on the document rather than on that button.

      A `<button>` inside a VS Code *part* does not inherit the page font: the workbench's own
      stylesheet names `-apple-system` for form controls, and it wins over Tailwind's
      `font-family: inherit`. That is true of every theme and every font a person picks in
      Appearance -- measured on `buddy-desktop-pet` with the default Hanken Grotesk, which computes
      the same `-apple-system` on the same control -- so it is the workbench's behaviour and not
      this theme's, and asserting otherwise here would pin a claim the app has never made. The
      third test measures a real control on a page that is not a part.
    */
    const page_font = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
    expect(page_font).toContain("Space Grotesk");
  });

  test("uninstalling the plugin falls back to a built-in and installing it again restores the saved choice", async ({ page }) => {
    await gotoScenario(page, "buddy-zero-theme");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    expect(await rootVar(page, "--background")).toBe(ZERO_LIGHT_BG);

    await page.evaluate(() => window.__cadreWorkbench!.setPluginInstalled("cadre.zero-theme", false));
    await expect.poll(() => rootVar(page, "--background")).not.toBe(ZERO_LIGHT_BG);
    expect(await rootVar(page, "--shadow-pop")).toBe("0 0 #0000");
    // The default built-in's own hairline (Alaya Lab outlines its panels), not Zero's 2px.
    expect(await rootVar(page, "--surface-border-width")).toBe("1px");
    expect(await rootSurface(page)).toBe("flat");
    const shadow = await (await settingsPopButton(page)).evaluate((el) => getComputedStyle(el).boxShadow);
    expect(shadow).not.toMatch(/4px 4px 0/);

    await page.evaluate(() => window.__cadreWorkbench!.setPluginInstalled("cadre.zero-theme", true));
    await expect.poll(() => rootVar(page, "--background")).toBe(ZERO_LIGHT_BG);
    expect(await rootSurface(page)).toBe("pop");
  });

  test("an app-level theme needs no daemon: the roster switch and the machine going offline leave it painted", async ({ page }) => {
    await gotoScenario(page, "buddy-zero-theme");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    expect(await rootVar(page, "--background")).toBe(ZERO_LIGHT_BG);

    await page.evaluate(() => window.__cadreWorkbench!.setMachinePluginEnabled("cadre.zero-theme", false));
    await page.evaluate(() => window.__cadreWorkbench!.setMachineOnline(false));
    // Settle a render, then read: a fallback to a built-in would have landed by now (the test above
    // observes it within one poll), so a still-painted token is the theme surviving, not a race.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await rootVar(page, "--background")).toBe(ZERO_LIGHT_BG);
    expect(await rootSurface(page)).toBe("pop");
  });

  /**
   * The other half of the pop surface: it must be **inert** in every theme that does not ask for it.
   *
   * `.surface-pop` is on every raised primitive in the app, so a built-in theme renders through it on
   * every page. Two things keep that free: the border width resolves to `0px` (which is what
   * Tailwind's preflight already sets on every element), and the shadow rule is gated on
   * `[data-surface="pop"]`, so the `shadow-sm`/`shadow-md`/`shadow-lg` a component asked for is still
   * the shadow it gets. Asserted rather than eyeballed, because the failure mode -- a `--tw-shadow`
   * fight that repaints every button in every theme -- is exactly the kind a screenshot review skims
   * past.
   */
  test("is inert in a theme that does not opt in: no border, and the component's own shadow survives", async ({ page }) => {
    await gotoScenario(page, "plugin-store-installed");
    expect(await rootSurface(page)).toBe("flat");
    expect(await rootVar(page, "--surface-border-width")).toBe("0px");
    expect(await rootVar(page, "--shadow-pop")).toBe("0 0 #0000");

    const paint = await page.locator("button.surface-pop").first().evaluate((el) => {
      const s = getComputedStyle(el);
      return { border: s.borderTopWidth, shadow: s.boxShadow };
    });
    expect(paint.border).toBe("0px");
    expect(paint.shadow).not.toMatch(/4px 4px/);
    // Not `none` either: the button declares `shadow-sm`, and the gate must not have eaten it.
    expect(paint.shadow).toMatch(/rgba?\(/);
  });

  test("the Plugin Store's Apply button makes the theme the window's theme", async ({ page }) => {
    await gotoScenario(page, "plugin-store-zero-theme-details");
    const dialog = page.getByRole("dialog", { name: "Gear Zero Theme" });
    await expect(dialog).toBeVisible();
    expect(await rootVar(page, "--background")).not.toBe(ZERO_LIGHT_BG);

    await dialog.getByRole("button", { name: "Apply the Gear Zero theme" }).click();
    await expect.poll(() => rootVar(page, "--background")).toBe(ZERO_LIGHT_BG);
    expect(await rootSurface(page)).toBe("pop");
    await expect(dialog.getByRole("button", { name: "Apply the Gear Zero theme" })).toHaveText("Applied");
    await expect(dialog.getByRole("button", { name: "Apply the Gear Zero theme" })).toBeDisabled();

    // A real control on a page that is not a workbench part: the theme's border, its hard shadow
    // and the type Apply took from it, all on the button that was just pressed.
    const paint = await dialog.getByRole("button", { name: "Apply the Gear Zero theme" }).evaluate((el) => {
      const s = getComputedStyle(el);
      return { border: s.borderTopWidth, shadow: s.boxShadow, font: s.fontFamily };
    });
    expect(paint.border).toBe("1px");
    expect(paint.shadow).toMatch(/rgb\(26, 26, 26\) 4px 4px 0(px)? 0(px)?/);
    expect(paint.font).toContain("Space Grotesk");
  });
});
