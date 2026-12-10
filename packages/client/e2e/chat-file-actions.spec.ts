/**
 * The file toolbar in a real browser (#1378, #1379, #1386).
 *
 * The rules are unit-tested (`transcript/fileActions.test.tsx`) and the daemon's refusals in Rust
 * (`crates/cadred/src/native_open_tests.rs`). What only this settles is the CSS: that the toolbar
 * really appears on hover and is reachable with the pointer, that a tile carries one too, and that
 * what is pressed reaches the wire as the `fs.openNative` the daemon expects.
 */
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

const README = "C:/work/cadre/games/rust-town/README.md";
const SCRIPT = "C:/work/cadre/games/rust-town/run_demo.bat";

async function sentOpenNative(page: import("@playwright/test").Page) {
  return page.evaluate(() =>
    (window.__cadreScenario?.sent ?? []).filter((command) => command.type === "fs.openNative"),
  );
}

test("a right-clicked path offers the four actions, and Show in folder asks the daemon for that file", async ({ page }) => {
  await gotoScenario(page, "session-file-actions");
  const menu = page.locator(`[data-cadre-file-actions="${README}"]`);
  await expect(menu).toHaveCount(0);

  // Hovering shows no floating toolbar icons.
  await page.locator(`[data-cadre-file-link="${README}"]`).hover();
  await expect(menu).toHaveCount(0);

  await page.locator(`[data-cadre-file-link="${README}"]`).click({ button: "right" });
  await expect(menu).toBeVisible();
  await expect(menu.locator("[data-cadre-file-action]")).toHaveCount(4);

  await menu.locator('[data-cadre-file-action="reveal"]').click();
  await expect.poll(() => sentOpenNative(page)).toEqual([
    expect.objectContaining({ action: "reveal", path: README, sessionId: "session-claude" }),
  ]);
});

test("opening a script asks first, and runs it only once the person agrees", async ({ page }) => {
  await gotoScenario(page, "session-file-actions");
  await page.locator(`[data-cadre-file-link="${SCRIPT}"]`).click({ button: "right" });
  await page.locator(`[data-cadre-file-actions="${SCRIPT}"] [data-cadre-file-action="open"]`).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(SCRIPT);
  await dialog.getByRole("button", { name: "Run it" }).click();
  await expect(dialog).toHaveCount(0);

  await expect.poll(() => sentOpenNative(page)).toEqual([
    expect.objectContaining({ action: "open", path: SCRIPT }),
    expect.objectContaining({ action: "open", path: SCRIPT, allowExecutable: true }),
  ]);
  // The first ask did not carry the flag: only the person's answer did.
  expect((await sentOpenNative(page))[0]).not.toHaveProperty("allowExecutable");
});

test("an image tile only shows Open in new tab on hover", async ({ page }) => {
  await gotoScenario(page, "session-file-actions");
  const tile = page.locator("[data-chat-image=ready]").first();
  await tile.hover();
  await expect(tile.getByRole("button", { name: "Open in new tab" })).toBeVisible();
  await expect(tile.locator("[data-cadre-file-actions]")).toHaveCount(0);
});

test("a session on another machine greys the native pair and sends nothing", async ({ page }) => {
  await gotoScenario(page, "session-file-actions-remote");
  await page.locator(`[data-cadre-file-link="${README}"]`).click({ button: "right" });
  const reveal = page.locator(`[data-cadre-file-actions="${README}"] [data-cadre-file-action="reveal"]`);
  await expect(reveal).toHaveAttribute("aria-disabled", "true");
  // Forced: Playwright treats `aria-disabled` as not clickable, and the point is that a click anyway
  // (a reader who presses the grey button) reaches nothing.
  await reveal.click({ force: true });
  await page.locator(`[data-cadre-file-actions="${README}"] [data-cadre-file-action="open"]`).click({ force: true });
  expect(await sentOpenNative(page)).toEqual([]);
});
