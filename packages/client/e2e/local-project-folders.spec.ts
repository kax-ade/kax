import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * #914 in a real browser: worktree sessions group under their repository, and a folder can be added
 * to a local project from the project's own menu.
 *
 * Its own small file because CI shards `e2e/` by file. Nothing is stored, so it stays parallel.
 */

test("sessions in a repository's worktrees are listed under the one repository", async ({ page }) => {
  await gotoScenario(page, "sidebar-local-worktrees");

  const chats = page.getByRole("region", { name: "chats" });
  const headings = chats.getByRole("heading", { level: 3 });
  await expect(headings.filter({ hasText: /^gear$/ })).toHaveCount(1);
  // Neither worktree -- the in-repo one nor the one elsewhere on disk -- is a heading of its own.
  await expect(headings.filter({ hasText: "cover-upload" })).toHaveCount(0);
  await expect(headings.filter({ hasText: "gear-godot-picker" })).toHaveCount(0);
  const gear = chats.getByRole("group", { name: "gear" });
  await expect(gear.getByRole("button", { name: /^open session / })).toHaveCount(3);
});

test("adds a detected folder to a local project from the project menu", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");

  const chats = page.getByRole("region", { name: "chats" });
  await chats.getByRole("button", { name: "actions for cadre" }).click();
  await page.getByRole("menuitem", { name: "Add folder…" }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Add a folder to cadre" })).toBeVisible();
  await dialog.getByRole("button", { name: "register D:/scratch/api" }).click();

  // Filed under cadre by the daemon: one `project.add` naming the project to file it under.
  await expect.poll(async () => page.evaluate(() =>
    (window.__cadreScenario?.sent ?? []).filter((command) => command.type === "project.add"),
  )).toEqual([expect.objectContaining({ type: "project.add", path: "D:/scratch/api", parentProjectId: "project-cadre" })]);
});

/**
 * The whole round trip against the scenario's daemon double (which answers `project.add` as cadred
 * does): add a registered project's folder to an **inferred** project. The add registers the inferred
 * folder first -- which re-keys its group, and the dialog must survive that -- then files `cadre`
 * under it, and the sidebar regroups on the answers.
 */
test("adding to an inferred project registers it, files the folder, and regroups the sidebar", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  const chats = page.getByRole("region", { name: "chats" });
  await chats.getByRole("button", { name: "actions for api" }).click();
  await page.getByRole("menuitem", { name: "Add folder…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "register C:/work/cadre" }).click();

  // `cadre` is its own project's only folder, so no confirm: it moves, and its project goes with it.
  await expect(dialog.getByRole("status")).toContainText("Added C:/work/cadre to api.");
  const adds = await page.evaluate(() =>
    (window.__cadreScenario?.sent ?? []).filter((command) => command.type === "project.add"));
  expect(adds).toEqual([
    expect.objectContaining({ path: "D:/scratch/api" }),
    expect.objectContaining({ path: "C:/work/cadre", parentProjectId: "project-api-machine-studio" }),
  ]);
  expect(adds[0]).not.toHaveProperty("parentProjectId");

  await dialog.getByRole("button", { name: "Done" }).click();
  const headings = chats.getByRole("heading", { level: 3 });
  await expect(headings.filter({ hasText: /^cadre$/ })).toHaveCount(0);
  await expect(
    chats.getByRole("group", { name: "api" }).getByRole("button", { name: /^open session .*Fix the transport race/ }),
  ).toBeVisible();
});

test("a folder filed under a project is part of it, and its own project is gone", async ({ page }) => {
  await gotoScenario(page, "sidebar-local-project-folders");

  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats.getByRole("heading", { level: 3 }).filter({ hasText: /^api$/ })).toHaveCount(0);
  await expect(
    chats.getByRole("group", { name: "cadre" }).getByRole("button", { name: /^open session .*Sketch the ingest endpoint/ }),
  ).toBeVisible();
  // The card names both folders the project now owns.
  const card = page.getByRole("dialog");
  await expect(card).toContainText("C:/work/cadre");
  await expect(card).toContainText("D:/scratch/api");
});

test("the menu offers no Add folder on Not in project", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  await page.getByRole("region", { name: "chats" }).getByRole("button", { name: "actions for Not in project" }).click();
  await expect(page.getByRole("menuitem", { name: "Add folder…" })).toHaveCount(0);
});
