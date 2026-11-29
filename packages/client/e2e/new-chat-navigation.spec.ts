import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";
import { newChatOnAnyMachine } from "./_newChat.js";

test("New chat replaces Projects without adding a generic draft to the sidebar", async ({ page }) => {
  await gotoScenario(page, "start-page-local-fresh");
  const projects = page.getByRole("button", { name: "Projects", exact: true });
  await expect(projects).toBeVisible();
  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toHaveCount(0);
  await projects.click();
  await expect(page.getByTestId("projects-page")).toBeVisible();
  await newChatOnAnyMachine(page);
  const composer = page.getByRole("textbox", { name: "message", exact: true });
  await expect(composer).toBeVisible();
  await expect(page.getByTestId("projects-page")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^open the new chat on /i })).toHaveCount(0);

  await composer.fill("Keep this draft");
  await projects.click();
  await expect(page.getByTestId("projects-page")).toBeVisible();
  await newChatOnAnyMachine(page);
  await expect(composer).toHaveValue("Keep this draft");
  await page.screenshot({ path: test.info().outputPath("new-chat.png") });
});
