import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **Edit project** (the panel that replaced the project-settings dialog), driven in a real browser.
 *
 * `ProjectSettingsPage.test.tsx` mounts the panel directly and asserts what it sends, what it
 * refuses to send and what it does with a refusal. What it cannot assert is the part that makes this
 * a feature rather than a component: that a user who has only the window in front of them can *reach*
 * it, and that the page they land on is about the project they were looking at rather than some other
 * one. Both are claims about the shell, so both are here.
 *
 * Its own file because CI shards by file and the suite is `fullyParallel`. Nothing below writes
 * anything -- the relay is not served in a scenario, and the rename itself is covered by the unit
 * suite and by the Go route tests -- so no `describe.serial`.
 */

/**
 * The one door: the project's own heading, which is where every project-level action lives.
 *
 * It used to be the sidebar's scope dropdown, because that dropdown *was* the project selector.
 * Since the inversion the scope control names a machine and the project is a heading in the list,
 * so the actions moved onto the thing they act on -- which is also what lets a reader act on a
 * project other than the one the editor happens to be in. The item is `Edit project` now rather
 * than `Project settings…`, and it opens a panel in the editor area rather than a dialog.
 */
async function openProjectMenu(page: import("@playwright/test").Page): Promise<void> {
  await page.getByRole("heading", { level: 3 }).filter({ hasText: "cadre" }).first()
    .getByLabel("actions for cadre").click();
  await expect(page.getByRole("menuitem", { name: "Edit project" })).toBeVisible();
}

/**
 * The route, end to end: a user in the switcher they already use finds the project's settings, and
 * the page names the project rather than the workspace.
 *
 * Naming is still the assertion that matters, for a sharper reason than before: the menu now hangs
 * off one heading among several, so "did I open the right project's settings" is a question the
 * reader can get wrong by one row. The panel's own title is the answer.
 */
test("Edit project opens a panel on the project it was pressed on, and names it", async ({ page }) => {
  await gotoScenario(page, "sidebar-org-project");
  await openProjectMenu(page);

  await page.getByRole("menuitem", { name: "Edit project" }).click();

  const dialog = page.getByRole("region", { name: "Edit cadre" });
  await expect(dialog).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const nav = dialog.getByRole("navigation", { name: "project settings sections" });
  await expect(nav.getByText("cadre")).toBeVisible();
  // Named rather than counted, so a third section arriving is a deliberate edit to this line instead
  // of a number nobody reads. `Worktrees` joined it in #1138; its own page has its own spec
  // (`worktrees.spec.ts`).
  await expect(nav.getByRole("button")).toHaveText(["General", "Worktrees"]);
  await expect(nav.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "page");
});

/**
 * The field is live for a workspace owner, and `Rename` turns on only once the name has changed.
 *
 * The second half is the whole of the empty-name rule as a user meets it: there is no error to read,
 * because there is no way to submit one. Typed rather than asserted on a fixture, since the state
 * being pinned is a *transition* -- enabled after an edit, disabled again when the edit is undone --
 * which a static shot cannot show.
 */
test("an owner can edit the name, and Rename waits for a real change", async ({ page }) => {
  await gotoScenario(page, "sidebar-org-project");
  await openProjectMenu(page);
  await page.getByRole("menuitem", { name: "Edit project" }).click();

  const dialog = page.getByRole("region", { name: "Edit cadre" });
  const field = dialog.getByLabel("project name");
  const rename = dialog.getByRole("button", { name: "rename project" });

  await expect(field).toHaveValue("cadre");
  await expect(field).toBeEnabled();
  await expect(rename).toBeDisabled();

  await field.fill("Ledger");
  await expect(rename).toBeEnabled();

  // Whitespace is not a name. The relay's schema is `min(1)` with no trim, so this rule is the
  // client's and nothing downstream would catch it.
  await field.fill("   ");
  await expect(rename).toBeDisabled();

  // And neither is the name it already has.
  await field.fill("cadre");
  await expect(rename).toBeDisabled();
});

/**
 * **The whole footprint, on one screen**: the project's folder on the machine in the sidebar, and
 * below it the folder on the other machine it is checked out on, under that machine's name.
 */
test("the panel lists this machine's folders, then the other machine's", async ({ page }) => {
  await gotoScenario(page, "sidebar-org-project");
  await openProjectMenu(page);
  await page.getByRole("menuitem", { name: "Edit project" }).click();
  const panel = page.getByRole("region", { name: "Edit cadre" });

  const here = panel.getByRole("list", { name: "folders on this machine" });
  await expect(here.getByText("C:/work/cadre")).toBeVisible();
  await expect(here.getByRole("button", { name: "remove C:/work/cadre" })).toBeVisible();

  const laptop = panel.getByRole("group", { name: "folders on Travel Laptop" });
  await expect(laptop.getByText("D:/work/cadre")).toBeVisible();
  // Read-only: a folder is changed from the machine it is on.
  await expect(laptop.getByRole("button")).toHaveCount(0);
});

/** Escape is the panel's way back, and the keyboard lands on the heading the action belonged to. */
test("Escape closes the panel and puts the keyboard back on the project heading", async ({ page }) => {
  await gotoScenario(page, "sidebar-org-project");
  await openProjectMenu(page);
  await page.getByRole("menuitem", { name: "Edit project" }).click();
  const panel = page.getByRole("region", { name: "Edit cadre" });
  await expect(panel).toBeVisible();
  // The caret went into the panel with the eye.
  await expect.poll(() => panel.evaluate((node) => node.contains(document.activeElement))).toBe(true);

  await page.keyboard.press("Escape");

  await expect(panel).toHaveCount(0);
  await expect(page.getByRole("button", { name: "cadre", expanded: true })).toBeFocused();
});
