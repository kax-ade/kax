import type { Locator } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

// Each case visits two scenarios; keep those boots sequential within this file.
test.describe.configure({ mode: "default" });

async function expectFieldSurface(field: Locator, height: number) {
  await expect(field).toBeVisible();
  await expect.poll(async () => (await field.boundingBox())!.height).toBe(height);
  const appearance = await field.evaluate((node) => {
    const probe = document.createElement("div");
    probe.style.backgroundColor = "var(--background)";
    document.body.append(probe);
    const background = getComputedStyle(probe).backgroundColor;
    probe.remove();
    const style = getComputedStyle(node);
    return { background, fill: style.backgroundColor, border: style.borderTopWidth, radius: parseFloat(style.borderTopLeftRadius) };
  });
  expect(appearance.fill).toBe(appearance.background);
  expect(appearance.border).toBe("1px");
  expect(appearance.radius).toBeLessThanOrEqual(4);
}

for (const mode of ["light", "dark"]) {
  for (const width of [390, 1280]) {
    test(`runtime and provider path fields share compact surfaces in ${mode} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await gotoScenario(page, "quick-setup-runtime", { query: { mode } });
      const runtime = page.getByTestId("node-runtime-settings");
      await runtime.getByRole("radio", { name: /^Path/ }).check();
      await expectFieldSurface(runtime.getByLabel("node path", { exact: true }), 28);
      await page.screenshot({ path: `screenshots/compact-runtime-${mode}-${width}.png`, animations: "disabled" });

      await gotoScenario(page, "quick-setup-agent", { query: { mode } });
      const provider = page.getByTestId("provider-settings");
      await provider.getByRole("radio", { name: /^Path/ }).check();
      await expectFieldSurface(provider.getByLabel("path to the Codex executable"), 28);
      expect(await provider.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      await page.screenshot({ path: `screenshots/compact-provider-${mode}-${width}.png`, animations: "disabled" });
    });
  }

  test(`regular settings fields and selects use the same quiet surface in ${mode}`, async ({ page }) => {
    await gotoScenario(page, "settings-connection-machine-name", { query: { mode } });
    await expectFieldSurface(page.getByLabel("default machine name", { exact: true }), 32);
    await gotoScenario(page, "settings-appearance", { query: { mode } });
    await expectFieldSurface(page.getByRole("combobox", { name: "language", exact: true }), 32);
  });
}
