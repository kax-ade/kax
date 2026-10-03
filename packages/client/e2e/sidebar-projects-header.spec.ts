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
