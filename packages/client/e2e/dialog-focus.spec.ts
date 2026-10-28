/**
 * **Where focus goes when a dialog closes**, driven rather than read off the markup.
 *
 * Measured before the fix, on all three of Settings, the spawn dialog and the sign-in dialog: open,
 * press `Escape`, and at +150 ms `document.activeElement === document.body`. The next `Tab` landed on
 * whatever the first stop in the document was - **Disconnect**, in the header that has since been
 * retired - so a keyboard user who dismissed a dialog was thrown to the top of the app, nowhere near
 * the control they had opened it from.
 *
 * The cause was one shared component (`ui/dialog.tsx`) and is fixed there, so these tests deliberately
 * drive three *different* dialogs opened from three different controls: a per-caller fix would pass
 * for one of them and fail for the others, and the point of putting it in the wrapper is that a
 * dialog added tomorrow inherits it.
 */
import { expect, test } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { gotoScenario } from "./_ready";

/**
 * What has focus, a moment after the dialog went away.
 *
 * The wait is not incidental: Radix restores focus from a `setTimeout(0)` inside `FocusScope`'s
 * unmount cleanup, so an assertion made synchronously with the close would pass against `<body>` on
 * a build with no restore at all. 150 ms is the interval the original defect was measured over.
 */
async function focusAfterClose(page: Page): Promise<{ label: string | null; text: string; tag: string }> {
  await page.waitForTimeout(150);
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    return {
      label: el?.getAttribute("aria-label") ?? null,
      text: (el?.textContent ?? "").trim().slice(0, 40),
      tag: el?.tagName.toLowerCase() ?? "none",
    };
  });
}

/*
  There were three, and the spawn dialog was the middle one. It is gone with `SpawnFlow` -- creating a
  chat is a composer in an editor tab now, not a modal (design 2026-08-21 §3.6) -- so this drives two.

  Two is still the claim: the fix lives in `ui/dialog.tsx`, and a per-caller one would pass for one of
  these and fail for the other. What is lost with the third is breadth rather than the argument, and
  the honest replacement would be a *third dialog* rather than a spawn surface that no longer exists.
*/
for (const [what, scenario, opener, dialogShows] of [
  ["settings", "connected-empty", "open settings", "Settings"],
  ["the workspace dialog", "sidebar-default", "add workspace", "Add a workspace"],
] as const) {
  test(`${what} hands focus back to the control that opened it`, async ({ page }) => {
    await gotoScenario(page, scenario);

    // Reached by keyboard, not by a click, so nothing here can pass because the test put focus in a
    // convenient place first.
    await page.getByRole("button", { name: opener }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.getByRole("dialog")).toContainText(dialogShows);

    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    const after = await focusAfterClose(page);
    // The named control, not merely "not body": returning to the wrong control is its own defect.
    expect(after, `${what} left focus on <${after.tag}>`).toMatchObject({ label: opener });
  });
}

/**
 * The same guarantee on the other way out.
 *
 * `Escape` and the close button take different routes through Radix - a dismiss versus a
 * `DialogClose` - and only one of them was measured. A fix that covered the measured one and not the
 * other would leave half the defect in place.
 */
test("the close button restores focus as well as Escape does", async ({ page }) => {
  await gotoScenario(page, "connected-empty");
  await page.getByRole("button", { name: "open settings" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();

  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  expect(await focusAfterClose(page)).toMatchObject({ label: "open settings" });
});

/**
 * The consequence, stated as the user experiences it: the first `Tab` after closing goes on from
 * where they were, instead of restarting at the top of the app. This is the assertion the original
 * report was really about - the old behaviour put the next `Tab` on the header's **Disconnect**.
 * Written against "the first control in the document" rather than that button, so deleting the header
 * (which has since happened) leaves the claim intact.
 */
test("the next Tab continues from the opener rather than the top of the app", async ({ page }) => {
  await gotoScenario(page, "connected-empty");
  await page.getByRole("button", { name: "open settings" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.waitForTimeout(150);

  await page.keyboard.press("Tab");
  const next = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute("aria-label"));
  // Whatever follows the settings button in the rail - the one thing it must not be is the first
  // control in the document, which is where a lost focus restarts from.
  const first = await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])");
    return el?.getAttribute("aria-label") ?? null;
  });
  expect(next).not.toBe(first);
});

/**
 * The case the wrapper alone was suspected of failing: **a dialog opened from a menu item**, which
 * the menu unmounts on its way out. `ui/dialog.tsx` measured that Radix's menu hands focus back to
 * its trigger before the dialog captures its opener, so no escape hatch is needed; this keeps that
 * claim checked. It used the machine menu's "Add project…" until that became the `+` in the
 * Projects header; the project heading's own `⋯` menu is the menu-item opener now.
 */
test.describe("a dialog opened from a menu item that unmounts", () => {
  test("returns focus to the menu's trigger rather than to the body", async ({ page }) => {
    await gotoScenario(page, "sidebar-default");
    const trigger = page.getByRole("button", { name: "actions for cadre" });
    await trigger.click();
    await page.getByRole("menuitem", { name: "Add folder…" }).click();
    // By name: the project heading's hover card is a dialog too, and the pointer may rest on it.
    await expect(page.getByRole("dialog", { name: "Add a folder to cadre" })).toBeVisible();

    await page.keyboard.press("Escape");
    const focused = await focusAfterClose(page);

    expect(focused.tag, `focus landed on <${focused.tag}>`).not.toBe("BODY");
    expect(focused.label).toBe("actions for cadre");
  });
});
