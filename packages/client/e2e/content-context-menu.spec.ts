import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test("text selection stays in the clicked message, and paste replaces only the selected field text", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await gotoScenario(page, "chat-images");
  const message = page.locator("[data-markdown]").filter({ hasText: /\S/ }).first();
  await message.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Context menu" });
  await expect(menu.getByRole("menuitem")).toHaveText(["Copy", "Select All"]);
  await menu.getByRole("menuitem", { name: "Select All" }).click();
  expect(await message.evaluate((node) => {
    const selection = getSelection();
    return !!selection?.toString() && node.contains(selection.anchorNode) && node.contains(selection.focusNode);
  })).toBe(true);

  const field = page.locator("textarea[data-cadre-composer]");
  await field.fill("First old last");
  await field.click({ button: "right" });
  await expect(menu.getByRole("menuitem")).toHaveText(["Copy", "Paste", "Select All"]);
  await menu.getByRole("menuitem", { name: "Select All" }).click();
  expect(await field.evaluate((node: HTMLTextAreaElement) => node.value.slice(node.selectionStart, node.selectionEnd))).toBe("First old last");

  await page.evaluate(() => navigator.clipboard.writeText("new"));
  await field.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(6, 9));
  // Open using the already-selected field so pointer placement cannot change the caret.
  await field.dispatchEvent("contextmenu", { button: 2, clientX: 520, clientY: 500 });
  await menu.getByRole("menuitem", { name: "Paste" }).click();
  await expect(field).toHaveValue("First new last");
  await field.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(6, 9));
  await field.dispatchEvent("contextmenu", { button: 2, clientX: 520, clientY: 500 });
  await menu.getByRole("menuitem", { name: "Copy" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("new");
});
test("an image menu groups actions, copies image bytes, and works in the lightbox", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await gotoScenario(page, "chat-images");
  const image = page.locator("[data-chat-image-img]").first();
  await image.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Context menu" });
  await expect(menu.getByRole("menuitem")).toHaveText(["Open in new tab", "Copy", "Add to chat", "Download"]);
  await expect(menu.getByRole("separator")).toHaveCount(2);
  await page.screenshot({ path: "screenshots/content-context-menu-image.png" });
  await menu.getByRole("menuitem", { name: "Copy", exact: true }).click();
  await expect.poll(() => page.evaluate(async () => (await navigator.clipboard.read()).flatMap((item) => item.types))).toContain("image/png");

  await image.click({ button: "right" });
  const add = menu.getByRole("menuitem", { name: "Add to chat" });
  await expect(add).toBeEnabled();
  await add.click();
  const composer = page.locator("[data-cadre-composer-root]");
  await expect(composer.getByText("relay-status.svg", { exact: true })).toBeVisible();
  await expect(composer.locator("textarea")).toHaveValue("");

  await image.click();
  const dialog = page.getByRole("dialog");
  await dialog.locator("[data-lightbox-image]").click({ button: "right" });
  await expect(dialog.getByRole("menu", { name: "Context menu" })).toBeVisible();
  const downloadPromise = page.waitForEvent("download");
  await menu.getByRole("menuitem", { name: "Download" }).click();
  expect(await (await downloadPromise).failure()).toBeNull();
  await expect(dialog).toBeVisible();
});

test("Explorer is offered only when the source file can be revealed locally", async ({ page }) => {
  for (const local of [true, false]) {
    await gotoScenario(page, local ? "session-file-actions" : "session-file-actions-remote");
    await page.locator("[data-chat-image-img]").first().click({ button: "right" });
    const menu = page.getByRole("menu", { name: "Context menu" });
    await expect(menu.getByRole("menuitem", { name: "Open in new tab" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Open in Explorer" })).toHaveCount(local ? 1 : 0);
  }
});

test("the embedded workbench opens an image tab from the menu without targeting another composer", async ({ page }) => {
  await gotoScenario(page, "buddy-chat-images");
  const image = page.locator("[data-turn-summary-section=images] [data-chat-image-img]").nth(1);
  await image.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Context menu" });
  const open = menu.getByRole("menuitem", { name: "Open in new tab" });
  await expect(open).toBeVisible();
  await open.click();
  const preview = page.locator("[data-image-pane-img]");
  await expect(preview).toBeVisible();
  await preview.click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: "Add to chat" })).toBeDisabled();
});
