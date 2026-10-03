import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * The sidebar section is **Projects**, with Add project as the `+` in its title bar (after the Codex
 * app), and it never says "No projects yet" over a list of projects.
 *
 * Its own small file because CI shards `e2e/` by file. Nothing is stored, so it stays parallel.
 */

test("the + beside the Projects heading adds a project and gives focus back", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");

  // This frame draws the section header itself; the workbench frame's title bar is checked in
  // `scenarios.spec.ts`. Either way it is one heading and one button, named the same.
  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
  const add = page.getByRole("button", { name: /^add project$/i });
  await expect(add).toBeVisible();

  await add.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("project machine")).toBeFocused();

  // Cancelling puts the reader back on the `+`, not on <body>.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(add).toBeFocused();

  // ...and a submit sends the same `project.add` the menu item used to.
  await add.click();
  await page.getByRole("dialog").getByLabel("project path").fill("C:/work/new-thing");
  await page.getByRole("dialog").getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const sent = await page.evaluate(() => window.__cadreScenario?.sent ?? []);
  expect(sent).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "project.add", machineId: "machine-studio", path: "C:/work/new-thing" }),
    ]),
  );
});

test("an upgraded install's kept folders are listed as projects, with no claim that there are none", async ({ page }) => {
  await gotoScenario(page, "start-page-local-upgraded");

  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats.getByRole("heading", { level: 3, name: "api" })).toHaveCount(1);
  await expect(chats.getByRole("heading", { level: 3, name: "notes" })).toHaveCount(1);
  await expect(chats).not.toContainText("No projects yet");
});

/**
 * The workbench frame, where the `+` is a VS Code view-title action rather than a React child: the
 * click goes through the menu item, the registered command and the registry back into `ChatList`.
 * A button whose command lost its handler would still be visible, so this presses it.
 */
test("the + in the workbench's Projects title bar opens the dialog, sends project.add and gives focus back", async ({ page }) => {
  // A workbench frame with a machine to add the folder to.
  await gotoScenario(page, "start-page-local-fresh");

  const title = page.locator(".part.sidebar .composite.title");
  await expect(title.locator(".title-label h2")).toHaveText("Projects");
  const add = title.getByRole("button", { name: "Add project", exact: true });

  await add.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // A pointer press: VS Code's toolbar buttons take no focus on mousedown, so without help the
  // dialog returned focus to wherever it had been (<body>, or the page in the editor area).
  await expect(add).toBeFocused();

  // And from the keyboard.
  await add.focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(add).toBeFocused();

  await add.click();
  await page.getByRole("dialog").getByLabel("project path").fill("C:/work/new-thing");
  await page.getByRole("dialog").getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(add).toBeFocused();
  await expect.poll(async () => page.evaluate(() =>
    (window.__cadreScenario?.sent ?? []).filter((command) => command.type === "project.add").map((command) => command.path),
  )).toEqual(["C:/work/new-thing"]);
});

test.describe("in Chinese", () => {
  test.use({ locale: "zh-CN" });

  // The title bar is VS Code's, registered once; the catalog for a non-English locale can land after
  // that. The title and the `+` must follow it, or the empty-state sentence -- which names the
  // title -- would point at a word that is not on screen.
  test("the workbench title and its + follow the locale", async ({ page }) => {
    await gotoScenario(page, "connected-empty");

    const title = page.locator(".part.sidebar .composite.title");
    await expect(title.locator(".title-label h2")).toHaveText("项目");
    await expect(title.getByRole("button", { name: "添加项目", exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "对话" })).toContainText("项目");
  });
});

// The same, switched mid-session: VS Code holds its own copies of the title and the action's label,
// so without the `languageChanged` hooks they would stay English beside a translated sidebar.
test("switching the language in Settings retitles the workbench section and its +", async ({ page }) => {
  await gotoScenario(page, "start-page-local-fresh");
  const title = page.locator(".part.sidebar .composite.title");
  await expect(title.locator(".title-label h2")).toHaveText("Projects");

  await page.getByRole("button", { name: "open settings" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Appearance", exact: true }).click();
  await page.getByRole("combobox", { name: "language" }).click();
  await page.getByRole("option", { name: /中文/ }).click();

  // Read by attribute: the Settings modal is still open, so the sidebar is `aria-hidden` behind it.
  await expect(title.locator(".title-label h2")).toHaveText("项目");
  await expect(title.locator('.action-label[aria-label="添加项目"]')).toHaveCount(1);
  await expect(title.locator('.action-label[aria-label="Add project"]')).toHaveCount(0);
});
