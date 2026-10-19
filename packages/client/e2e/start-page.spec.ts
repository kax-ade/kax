import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * #944 in a real browser: a fresh local workspace infers no project, its empty editor links to the
 * Import projects page, and a shared workspace's empty editor is a start page without it.
 *
 * Its own small file because CI shards `e2e/` by file. Nothing is stored, so it stays parallel.
 */

test("a fresh local workspace lists no project for discovered sessions, and imports them from the Import projects page", async ({ page }) => {
  await gotoScenario(page, "start-page-local-fresh");

  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats.getByRole("heading", { level: 3 })).toHaveCount(0);
  await expect(chats.getByRole("button", { name: /^open session / })).toHaveCount(0);
  await expect(chats).toContainText("No projects yet.");
  // Pointing at the one place a project is added from: the `+` in the PROJECTS title bar.
  await expect(chats).toContainText("+ beside Projects");

  const home = page.locator("[data-cadre-workspace-page='home']");
  // Home links to the page; the import itself is not on home.
  await expect(home.getByRole("button", { name: /^Import selected folders/ })).toHaveCount(0);
  await home.getByTestId("home-import-projects").click();
  const importPage = page.locator("[data-cadre-workspace-page='importProjects']");
  // Nothing ticked to start with: Select all, then one press imports them all.
  await importPage.getByRole("checkbox", { name: "Select all folders" }).check();
  await importPage.getByRole("button", { name: "Import selected folders (2)" }).click();

  // One `project.add` per folder: the worktree's session is in its repository's folder.
  await expect.poll(async () => page.evaluate(() =>
    (window.__cadreScenario?.sent ?? []).filter((command) => command.type === "project.add").map((command) => command.path),
  )).toEqual(["C:/work/api", "C:/scratch/notes"]);

  // The sidebar now lists both, with the worktree's conversation under the repository.
  await expect(chats.getByRole("heading", { level: 3, name: "api" })).toHaveCount(1);
  await expect(chats.getByRole("heading", { level: 3, name: "notes" })).toHaveCount(1);
  await expect(chats.getByRole("group", { name: "api" }).getByRole("button", { name: /^open session / })).toHaveCount(2);
  // ...and no longer claims there are none.
  await expect(chats).not.toContainText("No projects yet");
  await expect(importPage).toContainText("No local sessions outside a project.");
});

test("a shared workspace's empty editor is a start page with create project and no local import", async ({ page }) => {
  await gotoScenario(page, "start-page-relay");

  const start = page.locator("[data-cadre-workspace-page='home']");
  await expect(start.getByRole("heading", { level: 2, name: "Start" })).toBeVisible();
  await expect(start.getByTestId("home-import-projects")).toHaveCount(0);

  await start.getByRole("button", { name: "create a project in this workspace" }).click();
  // The new-project panel takes the start page's place in the editor area, name first.
  const panel = page.locator("[data-cadre-workspace-page='newProject']");
  await expect(panel.getByLabel("project name")).toBeFocused();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Escape puts the start page back, with the keyboard on the button that opened the panel.
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(start.getByRole("button", { name: "create a project in this workspace" })).toBeFocused();
});

test("closing Import projects puts the keyboard back on home's Import projects", async ({ page }) => {
  await gotoScenario(page, "start-page-local-fresh");
  const home = page.locator("[data-cadre-workspace-page='home']");
  await home.getByTestId("home-import-projects").focus();
  await page.keyboard.press("Enter");
  const importPage = page.locator("[data-cadre-workspace-page='importProjects']");
  await expect(importPage).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(importPage).toHaveCount(0);
  await expect(home.getByTestId("home-import-projects")).toBeFocused();
});

test("the start page gives way to a file opened with no chat", async ({ page }) => {
  await gotoScenario(page, "start-page-relay-file-open");
  await expect(page.locator("[data-cadre-workspace-page='home']")).toHaveCount(0);
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
});

