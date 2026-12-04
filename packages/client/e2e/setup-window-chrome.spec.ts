import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test("setup owns the macOS traffic lights until it closes", async ({ page }) => {
  await gotoScenario(page, "quick-setup-first-run", { query: { windowChrome: "mac" } });
  const setup = page.locator(".quick-setup-shell");
  const lights = setup.locator("[data-traffic-lights]");
  await expect(lights).toHaveCount(1);
  await expect(page.locator("[data-sidebar-head] [data-traffic-lights]")).toHaveCount(0);
  const lightBox = (await lights.boundingBox())!;
  const titleBox = (await setup.getByText("Setup this machine", { exact: true }).boundingBox())!;
  expect(lightBox.x).toBe(0);
  expect(lightBox.y).toBeLessThanOrEqual(12);
  expect(lightBox.width).toBe(78);
  expect(titleBox.x).toBeGreaterThanOrEqual(lightBox.x + lightBox.width);
  await page.screenshot({ path: "screenshots/quick-setup-window-chrome.png", animations: "disabled" });

  await page.getByRole("button", { name: "Set up later", exact: true }).click();
  await expect(setup).toHaveCount(0);
  await expect(page.locator("[data-window-title-bar] [data-traffic-lights]")).toHaveCount(1);
});

for (const layout of ["left", "right", "both"] as const) {
  test(`setup exposes ${layout} window controls without covering its content`, async ({ page }) => {
    await gotoScenario(page, "quick-setup-first-run", { query: { windowChrome: layout } });
    const setup = page.locator(".quick-setup-shell");
    const title = (await setup.getByText("Setup this machine", { exact: true }).boundingBox())!;
    const closeSetup = (await setup.getByRole("button", { name: "Set up later" }).boundingBox())!;
    if (layout !== "right") {
      const left = (await setup.locator("[data-window-controls=left]").boundingBox())!;
      expect(left.x).toBe(0);
      expect(left.x + left.width).toBeLessThanOrEqual(title.x);
      await expect(page.locator("[data-sidebar-head] [data-window-controls]")).toHaveCount(0);
    }
    if (layout !== "left") {
      const right = (await setup.locator("[data-window-controls=right]").boundingBox())!;
      expect(closeSetup.x + closeSetup.width).toBeLessThanOrEqual(right.x);
      expect(right.x + right.width).toBe(page.viewportSize()!.width);
    }
  });
}

test("maximized setup puts the window close button at the top-right corner", async ({ page }) => {
  await gotoScenario(page, "quick-setup-first-run", { query: { windowChrome: "right", windowMaximized: "1" } });
  const close = (await page.locator(".quick-setup-shell [data-window-button=close]").boundingBox())!;
  expect(close.y).toBe(0);
  expect(close.x + close.width).toBe(page.viewportSize()!.width);
  const hit = await page.evaluate(({ x }) => document.elementFromPoint(x, 0)?.closest("[data-window-button]")?.getAttribute("data-window-button"), { x: page.viewportSize()!.width - 1 });
  expect(hit).toBe("close");
});

for (const layout of ["left", "both"] as const) {
  test(`maximized setup puts ${layout} close at the top-left corner`, async ({ page }) => {
    await gotoScenario(page, "quick-setup-first-run", { query: { windowChrome: layout, windowMaximized: "1" } });
    const close = (await page.locator(".quick-setup-shell [data-window-button=close]").boundingBox())!;
    expect(close.x).toBe(0);
    expect(close.y).toBe(0);
    const hit = await page.evaluate(() => document.elementFromPoint(0, 0)?.closest("[data-window-button]")?.getAttribute("data-window-button"));
    expect(hit).toBe("close");
  });
}

test("the setup steps retain usable space in a narrow macOS window", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await gotoScenario(page, "quick-setup-first-run", { query: { windowChrome: "mac" } });
  const steps = (await page.locator(".setup-steps").boundingBox())!;
  const lights = (await page.locator(".quick-setup-shell [data-traffic-lights]").boundingBox())!;
  expect(steps.x).toBeGreaterThanOrEqual(lights.x + lights.width);
  expect(steps.width).toBeGreaterThanOrEqual(180);
  await expect(page.getByRole("button", { name: "Appearance", exact: true })).toBeInViewport();
});

test("setup returns the macOS controls to the title bar when the chat list is hidden", async ({ page }) => {
  await gotoScenario(page, "quick-setup-first-run", { query: { windowChrome: "mac" } });
  await page.getByRole("button", { name: "Set up later", exact: true }).click();
  await page.locator("[data-session-sidebar-toggle=titlebar]").click();
  await expect(page.locator("[data-window-title-bar] [data-traffic-lights]")).toHaveCount(1);
  await page.getByTestId("home-machine-settings").click();
  const machine = page.locator("[data-cadre-machine-settings]");
  await expect(machine).toBeVisible();
  await machine.getByRole("button", { name: "Daemon", exact: true }).click();
  const setupButton = machine.locator('[data-quick-setup-target="full"]');
  await expect(setupButton).toBeVisible();
  await setupButton.click();
  await expect(page.locator(".quick-setup-shell [data-traffic-lights]")).toHaveCount(1);
  await expect(page.locator("[data-window-title-bar] [data-traffic-lights]")).toHaveCount(0);
  await page.getByRole("button", { name: "Set up later", exact: true }).click();
  await expect(page.locator("[data-window-title-bar] [data-traffic-lights]")).toHaveCount(1);
});
