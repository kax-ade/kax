import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

// #980, owner decision 2026-10-26: an account that chose Secure tier keeps it, and Settings says so
// in a read-only note. The scenario holds one such account and one in the default mode.
for (const width of [390, 1024]) test(`the Secure mode note is read-only and on one account only at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 });
  await gotoScenario(page, "settings-account-secure-mode");
  const note = page.getByRole("note", { name: "Secure mode" });
  await expect(note).toHaveCount(1);
  await expect(note).toBeVisible();
  await expect(note).toContainText("Your password alone cannot unlock it on a new device.");
  await expect(note).toContainText("another device that holds this account's key");
  await expect(note).toContainText("docs/user-guide.md");
  await expect(note.locator("button, input, a, [role=switch], [role=radio]")).toHaveCount(0);
  // Both rows rendered, so the single note is the default account showing nothing new.
  await expect(page.getByText("Recovery code: configured")).toHaveCount(2);
  // On the Secure account (relay.test, first), above the default one's row.
  const noteBox = await note.boundingBox();
  const defaultRow = await page.getByText("default.relay.test", { exact: true }).boundingBox();
  expect(noteBox && defaultRow && noteBox.y < defaultRow.y).toBe(true);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
  expect(overflow).toBe(false);
});
