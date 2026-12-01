import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * Project settings, driven in a real browser.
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
 * than `Project settings…`, and it opens a dialog.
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
test("Edit project opens a dialog for the chosen project", async ({ page }) => {
  await gotoScenario(page, "sidebar-org-project");
  await openProjectMenu(page);

  await page.getByRole("menuitem", { name: "Edit project" }).click();

  const dialog = page.getByRole("dialog", { name: "Edit cadre" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("project path")).toHaveCount(0);
  const nav = dialog.getByRole("navigation", { name: "project settings sections" });
  await expect(nav.getByText("cadre")).toBeVisible();
  await expect(nav.getByRole("button")).toHaveText(["General", "Folders", "Permissions"]);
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

  const dialog = page.getByRole("dialog", { name: "Edit cadre" });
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
  const panel = page.getByRole("dialog", { name: "Edit cadre" });

  await panel.getByRole("button", { name: "Folders", exact: true }).click();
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
  const panel = page.getByRole("dialog", { name: "Edit cadre" });
  await expect(panel).toBeVisible();
  // The caret went into the panel with the eye.
  await expect.poll(() => panel.evaluate((node) => node.contains(document.activeElement))).toBe(true);

  await page.keyboard.press("Escape");

  await expect(panel).toHaveCount(0);
  await expect(page.getByRole("button", { name: "cadre", expanded: true })).toBeFocused();
});

test("project settings leaves Projects open and its rail spans the settings body", async ({ page }) => {
  await gotoScenario(page, "sidebar-org-project");
  await page.getByRole("button", { name: "Projects menu", exact: true }).click();
  await page.getByRole("menuitem", { name: "Open projects list" }).click();
  const projects = page.getByTestId("projects-page");
  await projects.getByRole("button", { name: "cadre", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit cadre" });
  await expect(dialog).toBeVisible();
  const box = (await dialog.boundingBox())!;
  expect(Math.round(box.width)).toBe(820);
  expect(Math.round(box.height)).toBe(560);
  const rail = (await dialog.getByRole("navigation", { name: "project settings sections" }).boundingBox())!;
  expect(Math.abs(rail.y + rail.height - box.y - box.height)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: test.info().outputPath("project-general.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(projects).toBeVisible();
  await expect(projects.getByRole("button", { name: "cadre", exact: true })).toBeFocused();
});

test("the owner can transfer from General and set a user's project role from Permissions", async ({ page }) => {
  await gotoScenario(page, "sidebar-org-project");
  await openProjectMenu(page);
  await page.getByRole("menuitem", { name: "Edit project" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit cadre" });
  await expect(dialog.getByText("Studio Owner")).toBeVisible();
  await dialog.getByRole("button", { name: "Permissions", exact: true }).click();
  const role = dialog.getByRole("combobox", { name: "role for Travel Teammate" });
  await expect(role).toContainText("Workspace role (member)");
  await role.click();
  await page.getByRole("option", { name: "viewer", exact: true }).click();
  await expect(role).toHaveText(/viewer/);
  await expect(role).not.toContainText("Workspace role");
  await page.screenshot({ path: test.info().outputPath("project-permissions.png"), animations: "disabled" });
  await role.click();
  await page.getByRole("option", { name: "Workspace role (member)" }).click();
  await expect(role).toContainText("Workspace role (member)");
  await dialog.getByRole("button", { name: "General", exact: true }).click();
  await dialog.getByRole("button", { name: "Transfer ownership", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "Transfer ownership" });
  await confirm.getByRole("combobox", { name: "New owner" }).click();
  await page.getByRole("option", { name: "Travel Teammate" }).click();
  await confirm.getByRole("button", { name: "Transfer ownership" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(dialog.getByText("Travel Teammate")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Transfer ownership", exact: true })).toHaveCount(0);
});
