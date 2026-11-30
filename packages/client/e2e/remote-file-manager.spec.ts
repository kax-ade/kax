import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test("the remote picker navigates folders and switches to a filtered grid", async ({ page }) => {
  await gotoScenario(page, "remote-file-picker");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("option", { name: /notes.txt/ })).toBeVisible();
  await dialog.getByRole("option", { name: /code Folder/ }).dblclick();
  await expect(dialog.getByRole("option", { name: /demo Folder/ })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Select", exact: true })).toBeDisabled();
  await dialog.getByRole("button", { name: "Parent folder" }).click();
  await dialog.getByRole("button", { name: "Grid view" }).click();
  await dialog.getByRole("textbox", { name: "Search files" }).fill("notes");
  await expect(dialog.getByRole("listbox", { name: "Remote files" }).getByRole("option")).toHaveCount(1);
  await dialog.getByRole("option", { name: /notes.txt/ }).click();
  await expect(dialog.getByRole("button", { name: "Select", exact: true })).toBeEnabled();
  const address = dialog.getByRole("textbox", { name: "Folder path" });
  await address.fill("/unavailable");
  await address.press("Enter");
  await expect(dialog.getByRole("alert")).toContainText("ENOENT");
  await expect(dialog.getByRole("listbox", { name: "Remote files" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Select", exact: true })).toBeDisabled();
});

test("the session Files tab opens alongside the chat and starts at its working directory", async ({ page }) => {
  await gotoScenario(page, "session-files");
  await page.getByRole("button", { name: "Files", exact: true }).click();
  const files = page.getByRole("region", { name: "Files", exact: true });
  await expect(files.getByRole("option", { name: /README.md/ })).toBeVisible();
  await expect(files.getByRole("button", { name: "Parent folder" })).toBeDisabled();
  await expect(page.locator("[data-session-panel]").first()).toBeVisible();
  await files.getByRole("option", { name: /docs Folder/ }).dblclick();
  await expect(files.getByRole("option", { name: /BUDGETS.md/ })).toBeVisible();
  await expect(files.getByRole("button", { name: "Parent folder" })).toBeEnabled();
  await files.getByRole("option", { name: /BUDGETS.md/ }).dblclick();
  await expect(page.getByRole("tab", { name: /BUDGETS.md/ })).toBeVisible();
  await expect(files).not.toBeVisible();
});
