import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";
import { newChatOnAnyMachine } from "./_newChat.js";

test("location controls show action tooltips and clear only the chosen scope", async ({ page }) => {
  await gotoScenario(page, "spawn-draft-recent-folders");
  const project = page.getByTestId("draft-project-picker");
  const folder = page.getByTestId("draft-folder-picker");
  const access = page.getByTestId("composer-permission-mode");
  const message = page.getByRole("textbox", { name: "message", exact: true });
  await message.fill("keep this message");
  await expect(access).toHaveAccessibleName("Ask for approval");

  for (const [control, label] of [
    [project, "Change the project for this chat"],
    [folder, "Change the folder for this chat"],
    [access, "Change permissions"],
  ] as const) {
    await control.hover();
    await expect(page.getByRole("tooltip", { name: label, exact: true })).toBeVisible();
    await expect(control.locator("svg")).toHaveCount(1);
    await expect(control).not.toHaveAttribute("aria-label");
  }

  await page.getByRole("button", { name: "Clear folder", exact: true }).click();
  await expect(folder).toHaveText("Choose folder");
  await expect(folder).toBeFocused();
  await expect(page.getByRole("tooltip", { name: "Choose a folder for this chat", exact: true })).toBeVisible();
  await expect(project).toHaveText("cadre");

  await page.getByRole("button", { name: "Clear project", exact: true }).click();
  await expect(project).toHaveText("Choose project");
  await expect(project).toBeFocused();
  await expect(page.getByRole("tooltip", { name: "Choose a project for this chat", exact: true })).toBeVisible();
  await expect(folder).toHaveCount(0);
  await expect(message).toHaveValue("keep this message");
});

test("project and folder open separate menus and changing projects clears the folder", async ({ page }) => {
  await gotoScenario(page, "spawn-draft-recent-folders");
  const project = page.getByTestId("draft-project-picker");
  const folder = page.getByTestId("draft-folder-picker");
  const projects = page.getByRole("dialog", { name: "Choose project" });
  const folders = page.getByRole("dialog", { name: "Choose folder" });
  await expect(project).toHaveText("cadre");
  await expect(folder).toHaveText("C:/work/cadre");
  await project.click();
  await expect(projects.getByRole("button", { name: "Add project", exact: true })).toBeVisible();
  await expect(folders).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("choose-project.png"), animations: "disabled" });

  await projects.getByRole("button", { name: "api", exact: true }).click();
  await expect(project).toHaveText("api");
  await expect(folder).toHaveText("Choose folder");
  await expect(folders).toHaveCount(0);
  await folder.click();
  await expect(projects).toHaveCount(0);
  await expect(folders.getByRole("button", { name: "C:/work/cadre", exact: true })).toHaveCount(0);
  await expect(folders.getByRole("button", { name: "Add folder…" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("choose-folder.png"), animations: "disabled" });

  await folders.getByRole("button", { name: "D:/scratch/api", exact: true }).click();
  await expect(folder).toHaveText("D:/scratch/api");
});

test("a draft can create a project and add a folder to that project", async ({ page }) => {
  await gotoScenario(page, "start-page-local-fresh");
  await newChatOnAnyMachine(page);
  const message = page.getByRole("textbox", { name: "message", exact: true });
  await message.fill("keep this draft");
  const projectTrigger = page.getByTestId("draft-project-picker");
  const folderTrigger = page.getByTestId("draft-folder-picker");
  await expect(projectTrigger).toBeVisible();
  await expect(folderTrigger).toHaveCount(0);
  await expect(page.getByText("Choose a project to work in.", { exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("no-project.png"), animations: "disabled" });
  await projectTrigger.focus();
  await projectTrigger.press("Enter");
  const addProject = page.getByRole("dialog", { name: "Choose project" }).getByRole("button", { name: "Add project", exact: true });
  await expect(addProject).toBeFocused();
  await addProject.click();
  const project = page.getByRole("region", { name: "New project", exact: true });
  await project.getByLabel("project path").fill("C:/work/new-draft-project");
  await project.getByRole("button", { name: "Create", exact: true }).click();
  await expect(message).toHaveValue("keep this draft");
  await expect(projectTrigger).toHaveText("new-draft-project");
  await expect(folderTrigger).toBeVisible();
  const popup = page.getByRole("dialog", { name: "Choose folder" });
  await expect(popup.getByRole("button", { name: "C:/work/new-draft-project", exact: true })).toBeVisible();
  await popup.getByRole("button", { name: "Add folder…" }).click();
  const add = page.getByRole("dialog", { name: "Add a folder to new-draft-project", exact: true });
  await add.getByLabel("project path").fill("C:/work/new-draft-notes");
  await add.getByRole("button", { name: "Add folder", exact: true }).click();
  await expect(add).toHaveCount(0);
  await expect(folderTrigger).toHaveText("C:/work/new-draft-notes");
  await expect(message).toHaveValue("keep this draft");
  const sent = await page.evaluate(() => window.__cadreScenario?.sent ?? []);
  expect(sent).toContainEqual(expect.objectContaining({
    type: "project.add", path: "C:/work/new-draft-notes", parentProjectId: expect.any(String),
  }));
});
