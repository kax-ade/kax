import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";
import { newChatOnAnyMachine } from "./_newChat.js";

test("the new chat location picker shows projects before folders", async ({ page }) => {
  await gotoScenario(page, "spawn-draft-recent-folders");
  const trigger = page.getByRole("button", { name: "Project and folder", exact: true });
  await trigger.click();
  const popup = page.getByRole("dialog", { name: "Project and folder" });
  await expect(popup.getByRole("group", { name: "Choose project" })).toBeVisible();
  await expect(popup.getByRole("group", { name: "Choose folder" })).toHaveCount(0);
  await expect(popup.getByRole("button", { name: "Add project", exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("choose-project.png"), animations: "disabled" });

  await popup.getByRole("button", { name: "cadre", exact: true }).click();
  await expect(popup.getByRole("group", { name: "Choose folder" })).toBeVisible();
  await expect(popup.getByRole("group", { name: "Choose project" })).toHaveCount(0);
  await expect(popup.getByRole("button", { name: "Add folder…" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("choose-folder.png"), animations: "disabled" });

  await popup.getByRole("button", { name: "Back to projects" }).click();
  await popup.getByRole("button", { name: "api", exact: true }).click();
  await popup.getByRole("button", { name: "D:/scratch/api", exact: true }).click();
  await expect(trigger).toContainText("api / D:/scratch/api");
});

test("a draft can create a project and add a folder to that project", async ({ page }) => {
  await gotoScenario(page, "start-page-local-fresh");
  await newChatOnAnyMachine(page);
  const message = page.getByRole("textbox", { name: "message", exact: true });
  await message.fill("keep this draft");
  const trigger = page.getByRole("button", { name: "Project and folder", exact: true });
  await trigger.click();
  const popup = page.getByRole("dialog", { name: "Project and folder" });
  await popup.getByRole("button", { name: "Add project", exact: true }).click();
  const project = page.getByRole("region", { name: "New project", exact: true });
  await project.getByLabel("project path").fill("C:/work/new-draft-project");
  await project.getByRole("button", { name: "Create", exact: true }).click();
  await expect(message).toHaveValue("keep this draft");
  await expect(popup.getByRole("group", { name: "Choose folder" })).toBeVisible();
  await expect(popup.getByRole("button", { name: "C:/work/new-draft-project", exact: true })).toBeVisible();
  await popup.getByRole("button", { name: "Add folder…" }).click();
  const add = page.getByRole("dialog", { name: "Add a folder to new-draft-project", exact: true });
  await add.getByLabel("project path").fill("C:/work/new-draft-notes");
  await add.getByRole("button", { name: "Add folder", exact: true }).click();
  await expect(add).toHaveCount(0);
  await expect(trigger).toContainText("new-draft-project / C:/work/new-draft-notes");
  await expect(message).toHaveValue("keep this draft");
  const sent = await page.evaluate(() => window.__cadreScenario?.sent ?? []);
  expect(sent).toContainEqual(expect.objectContaining({
    type: "project.add", path: "C:/work/new-draft-notes", parentProjectId: expect.any(String),
  }));
});
