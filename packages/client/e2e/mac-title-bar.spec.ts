import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const scenario of ["workbench-shell", "workbench-shell-dark", "workbench-rail-auto-hide", "workbench-session-sidebar-hidden"]) {
  test(`macOS title bar keeps the controls and current chat: ${scenario}`, async ({ page }) => {
    await gotoScenario(page, scenario, { query: { windowChrome: "mac" } });
    const bar = page.locator("[data-window-title-bar]");
    const lights = bar.locator("[data-traffic-lights]");
    const toggle = bar.locator("[data-session-sidebar-toggle=titlebar]");
    const title = bar.locator("[data-window-chat-title]");
    await expect(page.locator("[data-traffic-lights]")).toHaveCount(1);
    await expect(toggle).toBeVisible();
    await expect(title).toHaveText("session-editor");
    await expect(bar.getByText("Gear Cadre", { exact: true })).toHaveCount(0);
    const bounds = (await bar.boundingBox())!;
    const lightBounds = (await lights.boundingBox())!;
    const toggleBounds = (await toggle.boundingBox())!;
    expect(bounds).toMatchObject({ x: 0, y: 0, width: page.viewportSize()!.width, height: 48 });
    expect(lightBounds.x).toBe(0);
    expect(toggleBounds.x).toBeGreaterThanOrEqual(lightBounds.x + lightBounds.width);
    await expect(page.locator("[data-session-sidebar-toggle]:visible")).toHaveCount(1);
    await expect(bar.locator("[data-drag-spacer]")).toHaveCount(1);
    const titleBounds = (await title.boundingBox())!;
    const dragHandled = await page.evaluate(({ x, y }) => {
      const target = document.elementFromPoint(x, y)!;
      const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    }, { x: titleBounds.x + 24, y: titleBounds.y + titleBounds.height / 2 });
    expect(dragHandled).toBe(true);
    if (scenario === "workbench-shell") {
      const nav = page.locator('[data-rail-host="pinned"] > nav');
      await expect(nav).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(page.locator('[data-rail-host="pinned"]')).toHaveCSS("border-radius", "0px");
      await page.screenshot({ path: "screenshots/mac-title-bar.png", animations: "disabled" });
    }
    if (scenario === "workbench-shell-dark") await page.screenshot({ path: "screenshots/mac-title-bar-dark.png", animations: "disabled" });
  });
}

test("the titlebar toggle stays in place, keeps focus and tracks the editor", async ({ page }) => {
  await gotoScenario(page, "workbench-shell", { query: { windowChrome: "mac" } });
  const toggle = page.locator("[data-session-sidebar-toggle=titlebar]");
  const title = page.locator("[data-window-chat-title]");
  const editor = page.locator("[data-editor-column]");
  await expect.poll(async () => Math.abs((await title.boundingBox())!.x - (await editor.boundingBox())!.x)).toBeLessThanOrEqual(1);
  await toggle.focus();
  await toggle.click();
  await expect(page.locator("[data-session-sidebar-frame]")).toBeHidden();
  await expect(page.getByRole("button", { name: "show sidebar" })).toBeFocused();
  await expect.poll(async () => (await title.boundingBox())!.x).toBeGreaterThanOrEqual((await toggle.boundingBox())!.x + (await toggle.boundingBox())!.width);
  await page.getByRole("button", { name: "show sidebar" }).click();
  await expect(page.locator("[data-session-sidebar-frame]")).toBeVisible();
  await expect(page.getByRole("button", { name: "hide sidebar" })).toBeFocused();
  const grip = (await page.locator("[data-session-sidebar-resize]").boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2 + 80, grip.y + grip.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => Math.abs((await title.boundingBox())!.x - (await editor.boundingBox())!.x)).toBeLessThanOrEqual(1);
});

test("the title bar does not retain a chat title when a file is selected", async ({ page }) => {
  await gotoScenario(page, "workbench-shell", { query: { windowChrome: "mac" } });
  await expect(page.locator("[data-window-chat-title]")).toHaveText("session-editor");
  await page.evaluate(() => window.__cadreWorkbench!.openFile("C:/work/cadre/packages/client/src/sample.ts"));
  await expect(page.locator("[data-window-chat-title]")).toHaveCount(0);
  await page.locator(".tabs-container .tab", { hasText: "session-editor" }).click();
  await expect(page.locator("[data-window-chat-title]")).toHaveText("session-editor");
});

test("a long chat title truncates without covering the sidebar toggle", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 800 });
  await gotoScenario(page, "buddy-long-title", { query: { windowChrome: "mac" } });
  const title = page.locator("[data-window-chat-title]");
  const label = title.locator("span");
  await expect(title).toBeVisible();
  await expect.poll(() => label.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  const toggle = (await page.locator("[data-session-sidebar-toggle=titlebar]").boundingBox())!;
  expect((await title.boundingBox())!.x).toBeGreaterThanOrEqual(toggle.x + toggle.width);
});
