import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * The sidebar section is **Projects**, with Add project as the `+` in its title bar (after the Codex
 * app), and it never says "No projects yet" over a list of projects.
 *
 * Its own small file because CI shards `e2e/` by file. Nothing is stored, so it stays parallel.
 */

test("the + beside the Projects heading opens the new-project panel and gives focus back", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");

  // This frame draws the section header itself; the workbench frame's title bar is checked in
  // `scenarios.spec.ts`. Either way it is one heading and one button, named the same.
  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
  const add = page.getByRole("button", { name: /^add project$/i });
  await expect(add).toBeVisible();

  await add.click();
  // A panel in the editor area, the surface a new chat gets -- not a dialog over the window.
  const panel = page.getByRole("region", { name: "New project" });
  await expect(panel).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(panel.getByLabel("project machine")).toBeFocused();

  // Escape puts the reader back on the `+`, not on <body>.
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(add).toBeFocused();

  // ...and a submit sends the same `project.add` the dialog did.
  await add.click();
  await panel.getByLabel("project path").fill("C:/work/new-thing");
  await panel.getByRole("button", { name: "Create", exact: true }).click();
  await expect(panel).toHaveCount(0);
  const sent = await page.evaluate(() => window.__cadreScenario?.sent ?? []);
  expect(sent).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "project.add", machineId: "machine-studio", path: "C:/work/new-thing" }),
    ]),
  );
});

/**
 * **Several folders, one project.** Typed, browsed or picked from the folders sessions have run in,
 * each is staged in the list first; Create registers the first and files the rest under it, which is
 * what `parentProjectId` on the later `project.add`s says.
 */
test("the new-project panel creates one project from several folders", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  await page.getByRole("button", { name: /^add project$/i }).click();
  const panel = page.getByRole("region", { name: "New project" });

  const field = panel.getByLabel("project path");
  await field.fill("C:/work/ledger");
  await field.press("Enter");
  await field.fill("C:/work/ledger-docs");
  await panel.getByRole("button", { name: "Add to list" }).click();
  // A detected folder, picked rather than typed.
  await panel.getByRole("button", { name: /^add .*api$/ }).click();

  const staged = panel.getByRole("list", { name: "folders to add" });
  await expect(staged.getByRole("listitem")).toHaveCount(3);
  await panel.getByRole("button", { name: "Create with 3 folders" }).click();
  await expect(panel).toHaveCount(0);

  const adds = await page.evaluate(() =>
    (window.__cadreScenario?.sent ?? []).filter((command) => command.type === "project.add"));
  expect(adds).toHaveLength(3);
  expect(adds[0]).toMatchObject({ path: "C:/work/ledger" });
  expect(adds[0]).not.toHaveProperty("parentProjectId");
  expect(adds[1]).toMatchObject({ path: "C:/work/ledger-docs", parentProjectId: expect.any(String) });
  expect(adds[2]).toMatchObject({ parentProjectId: adds[1]!.parentProjectId });
});

test("an upgraded install's kept folders are listed as projects, with no claim that there are none", async ({ page }) => {
  await gotoScenario(page, "start-page-local-upgraded");

  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats.getByRole("heading", { level: 3, name: "api" })).toHaveCount(1);
  await expect(chats.getByRole("heading", { level: 3, name: "notes" })).toHaveCount(1);
  await expect(chats).not.toContainText("No projects yet");
});

/**
 * The workbench frame, where `ChatList` draws PROJECTS and its `+` into the VS Code pane's own title
 * strip (it was a VS Code view-title action, styled by VS Code, until it was made the same control
 * as a project heading's `+`). Pressed for real, because a button in the right place that opened
 * nothing would still be visible.
 */
test("the + in the workbench's Projects title bar opens the panel, sends project.add and gives focus back", async ({ page }) => {
  // A workbench frame with a machine to add the folder to.
  await gotoScenario(page, "start-page-local-fresh");

  const title = page.locator(".part.sidebar .composite.title");
  await expect(title.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
  const add = title.getByRole("button", { name: "add project", exact: true });

  await add.click();
  const panel = page.getByRole("region", { name: "New project" });
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  // A pointer press, and focus comes back to the `+`: it is an ordinary button of ours now, so it
  // took focus on the press (VS Code's toolbar buttons did not, and needed help to get it back).
  await expect(add).toBeFocused();

  // And from the keyboard.
  await add.focus();
  await page.keyboard.press("Enter");
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(add).toBeFocused();

  await add.click();
  await panel.getByLabel("project path").fill("C:/work/new-thing");
  await panel.getByRole("button", { name: "Create", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(add).toBeFocused();
  await expect.poll(async () => page.evaluate(() =>
    (window.__cadreScenario?.sent ?? []).filter((command) => command.type === "project.add").map((command) => command.path),
  )).toEqual(["C:/work/new-thing"]);
});

test.describe("in Chinese", () => {
  test.use({ locale: "zh-CN" });

  // The heading in the title strip is ours and renders from the catalog, which for a non-English
  // locale can land after the workbench starts. The title and the `+` must follow it, or the
  // empty-state sentence -- which names the title -- would point at a word that is not on screen.
  test("the workbench title and its + follow the locale", async ({ page }) => {
    await gotoScenario(page, "connected-empty");

    const title = page.locator(".part.sidebar .composite.title");
    await expect(title.getByRole("heading", { name: "项目", exact: true })).toBeVisible();
    await expect(title.getByRole("button", { name: "添加项目", exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "对话" })).toContainText("项目");
  });
});

// The same, switched mid-session: VS Code holds its own copies of the title and the action's label,
// so without the `languageChanged` hooks they would stay English beside a translated sidebar.
test("switching the language in Settings retitles the workbench section and its +", async ({ page }) => {
  await gotoScenario(page, "start-page-local-fresh");
  const title = page.locator(".part.sidebar .composite.title");
  // Ours, drawn into the strip -- VS Code's own `.title-label` is hidden beside it.
  const heading = title.locator(".cadre-owned-title-host h2");
  await expect(heading).toHaveText("Projects");

  await page.getByRole("button", { name: "open settings" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Appearance", exact: true }).click();
  await page.getByRole("combobox", { name: "language", exact: true }).click();
  await page.getByRole("option", { name: /中文/ }).click();

  // Read by attribute: the Settings modal is still open, so the sidebar is `aria-hidden` behind it.
  await expect(heading).toHaveText("项目");
  await expect(title.locator('button[aria-label="添加项目"]')).toHaveCount(1);
  await expect(title.locator('button[aria-label="add project"]')).toHaveCount(0);
});
