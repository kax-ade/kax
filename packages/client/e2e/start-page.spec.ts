import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * #944 in a real browser: a fresh local workspace infers no project, its empty editor offers the
 * import, and a shared workspace's empty editor is a start page without it.
 *
 * Its own small file because CI shards `e2e/` by file. Nothing is stored, so it stays parallel.
 */

test("a fresh local workspace lists no project for discovered sessions, and imports them in one press", async ({ page }) => {
  await gotoScenario(page, "start-page-local-fresh");

  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats.getByRole("heading", { level: 3 })).toHaveCount(0);
  await expect(chats.getByRole("button", { name: /^open session / })).toHaveCount(0);
  await expect(chats).toContainText("No projects yet.");
  // Pointing at the one place a project is added from: the `+` in the PROJECTS title bar.
  await expect(chats).toContainText("+ beside Projects");

  const home = page.locator("[data-cadre-workspace-page='home']");
  await home.getByTestId("start-import-local-button").click();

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
  await expect(home).toContainText("No local sessions outside a project.");
});

test("a shared workspace's empty editor is a start page with create project and no local import", async ({ page }) => {
  await gotoScenario(page, "start-page-relay");

  const start = page.locator("[data-cadre-workspace-page='home']");
  await expect(start.getByRole("heading", { level: 2, name: "Start" })).toBeVisible();
  await expect(start.getByTestId("start-import-local")).toHaveCount(0);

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

test("the start page gives way to a file opened with no chat", async ({ page }) => {
  await gotoScenario(page, "start-page-relay-file-open");
  await expect(page.locator("[data-cadre-workspace-page='home']")).toHaveCount(0);
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
});

