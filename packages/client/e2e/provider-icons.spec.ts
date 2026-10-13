import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test("response header shows branded provider, recorded model, effort and duration", async ({ page }) => {
  await gotoScenario(page, "message-actions-at-rest");
  const header = page.locator("[data-round-header]").last();
  await expect(header).toContainText("Claude");
  await expect(header).toContainText("claude-opus-4-6");
  await expect(header).toContainText("high");
  await expect(header).toContainText("cooked for");
  const icon = header.locator("[data-provider-icon='claude']");
  await expect(icon).toHaveAttribute("data-provider-working", "false");
  await expect(icon).toHaveCSS("animation-name", "none");
  const asset = await icon.evaluate(async (el) => {
    if (el instanceof HTMLImageElement) {
      await el.decode();
      return el.currentSrc;
    }
    return getComputedStyle(el).maskImage.match(/url\("?([^")]+)/)?.[1];
  });
  expect(asset).toBeTruthy();
  const response = await page.request.get(asset!);
  expect(response.ok()).toBe(true);
  expect(await response.text()).toContain("<svg");
  await expect(header.locator("[data-round-label]")).toHaveCSS("font-size", "12px");
});

test("working provider rotates and respects reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await gotoScenario(page, "session-rounds-running");
  const icon = page.locator("[data-round-running] [data-round-header] [data-provider-icon]");
  await expect(icon).toHaveAttribute("data-provider-working", "true");
  await expect(icon).toHaveCSS("animation-name", "spin");
  const historicalIcons = page.locator("[data-round]:not([data-round-running]) [data-round-header] [data-provider-icon]");
  expect(await historicalIcons.count()).toBeGreaterThan(0);
  for (const historical of await historicalIcons.all()) {
    await expect(historical).toHaveAttribute("data-provider-working", "true");
    await expect(historical).toHaveCSS("animation-name", "spin");
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(icon).toHaveCSS("animation-name", "none");
  for (const historical of await historicalIcons.all()) await expect(historical).toHaveCSS("animation-name", "none");
});

test("settings use branded icons for all providers", async ({ page }) => {
  await gotoScenario(page, "settings-this-machine-providers");
  for (const vendor of ["claude", "codex", "gemini"]) {
    await expect(page.locator(`nav [data-provider-icon='${vendor}']`)).toBeVisible();
  }
});

test("session rows replace the status dot with a provider logo only on hover", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  await expect(page.locator("[data-session-sidebar]")).toHaveCSS("width", "308px");
  const providers = page.locator("[data-session-provider]");
  expect(await providers.count()).toBeGreaterThan(0);
  await page.mouse.move(0, 0);
  for (const provider of await providers.all()) {
    const icon = provider.locator("[data-provider-icon]");
    await expect(icon).toBeHidden();
    await expect(provider.locator("[data-session-status-dot]")).toBeVisible();
    if (await icon.getAttribute("data-provider-icon") !== "codex") {
      expect(await icon.evaluate((el) => el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0)).toBe(true);
    }
  }
  const first = providers.first();
  const row = first.locator("..");
  const before = await row.boundingBox();
  await row.hover();
  await expect(first.locator("[data-provider-icon]")).toBeVisible();
  await expect(first.locator("[data-session-status-dot]")).toBeHidden();
  await expect(row.locator("[data-session-time]")).toHaveCSS("opacity", "0");
  expect(await row.boundingBox()).toEqual(before);
  await page.screenshot({ path: "screenshots/sidebar-provider-logos.png" });
  await page.mouse.move(0, 0);
  await expect(first.locator("[data-provider-icon]")).toBeHidden();
  await expect(first.locator("[data-session-status-dot]")).toBeVisible();
});

test.describe("touch", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 800 } });
  test("user actions remain visible on a touch device", async ({ page }) => {
    await gotoScenario(page, "message-actions-at-rest");
    await expect(page.locator("[data-message-actions='user']").first()).toHaveCSS("opacity", "1");
  });
});
