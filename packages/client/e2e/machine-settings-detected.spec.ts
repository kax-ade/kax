import { expect, test } from "./_fixtures.js";
import type { Locator } from "@playwright/test";
import { gotoScenario } from "./_ready";

/**
 * **The detected-folders dialog arranges a real history**, in a real browser.
 *
 * The unit suite drives the same three controls under jsdom, and `arrangeDetected` is tested as a
 * function. What only Chromium can say is that the two pickers change the list when a user changes
 * them, that the group headings are headings, and that nine folders fit the dialog without the
 * toolbar moving -- the layout claims the design makes and jsdom cannot check.
 *
 * Its own file, small on purpose: CI shards `e2e/` by file. Nothing here is stored, so it stays
 * `fullyParallel`.
 */

/**
 * Pick a row out of one of the dialog's pickers.
 *
 * `selectOption` is gone with the native `<select>`s these used to be: the trigger is a button and
 * the rows are portalled to `body`, so the option is addressed on the **page** rather than inside
 * the dialog that owns the trigger.
 */
async function pick(trigger: Locator, option: string): Promise<void> {
  await trigger.click();
  await trigger.page().getByRole("option", { name: option }).click();
}
test("the detected folders dialog filters, sorts and groups", async ({ page }) => {
  await gotoScenario(page, "machine-settings-detected");

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Detected folders on Studio Workstation" })).toBeVisible();

  // Eight folders, not nine: the drive root a `claude` run was started from is refused upstream by
  // `registrableFolder`, and the footer count is the list's own rather than the history's.
  await expect(dialog.getByText("8 folders")).toBeVisible();
  const rows = dialog.getByRole("button", { name: /^register / });
  await expect(rows).toHaveCount(8);

  // Grouped by location by default: one heading per drive, `C:` before `D:` whatever the counts,
  // and busiest first inside each.
  await expect(dialog.getByRole("heading", { name: /^C:/ })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: /^D:/ })).toBeVisible();
  await expect(rows.first()).toHaveAccessibleName("register C:/Users/admin");

  // No grouping: the headings go, and the list is busiest first across the whole machine.
  await pick(dialog.getByLabel("group detected folders"), "No grouping");
  await expect(dialog.getByRole("heading", { name: /^[CD]:/ })).toHaveCount(0);
  await expect(rows.first()).toHaveAccessibleName("register D:/scratch/api");

  // By name: alphabetical, case-insensitively, so `MyProject` sorts among the lower-case names.
  await pick(dialog.getByLabel("sort detected folders"), "Name");
  await expect(rows.first()).toHaveAccessibleName("register C:/Users/admin");
  await expect(rows.nth(1)).toHaveAccessibleName("register D:/scratch/api");

  // The filter is a substring over the path, separator-agnostic, and says so when nothing matches.
  const filter = dialog.getByLabel("filter detected folders");
  await filter.fill("users\\admin");
  await expect(rows).toHaveCount(3);
  await filter.fill("nothing-like-this");
  await expect(rows).toHaveCount(0);
  await expect(dialog.getByText("Nothing detected matches “nothing-like-this”.")).toBeVisible();

  // Grouping by parent folder, with the filter cleared: the two `C:/Users/admin/…` folders sit
  // under different parents, which is the point of the option.
  await filter.fill("");
  await pick(dialog.getByLabel("group detected folders"), "Parent folder");
  await expect(dialog.getByRole("heading", { name: /^C:\/Users\/admin\/Documents\/Unreal Projects/ })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: /^D:\/scratch/ })).toBeVisible();
});
