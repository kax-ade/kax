import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1280]) {
  for (const scenario of ["quick-setup-runtime", "settings-connection-node-runtime"]) {
    test(`${scenario} keeps source rows and details steady at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await gotoScenario(page, scenario);
      const runtime = page.getByTestId("node-runtime-settings");
      const details = runtime.getByTestId("node-runtime-status");
      await expect(details).toBeVisible();
      await expect(details.getByText("Minimum Node.js", { exact: true })).toHaveCount(0);
      await expect(details.getByText("Download version", { exact: true })).toHaveCount(0);
      const rows = runtime.locator("[data-node-source]");
      await expect.poll(() => rows.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height))).toEqual([64, 64, 64]);
      const before = await rows.evaluateAll((nodes) => nodes.map((node) => ({ height: node.getBoundingClientRect().height, top: node.getBoundingClientRect().top })));
      expect(before.map((row) => row.height)).toEqual([64, 64, 64]);
      const relativeTop = await details.evaluate((node) => node.getBoundingClientRect().top - node.closest('[data-testid="node-runtime-settings"]')!.getBoundingClientRect().top);
      await expect(runtime.getByLabel("node path", { exact: true })).toHaveCount(0);
      await runtime.locator('[data-node-source="custom"] input[type="radio"]').check();
      await expect(page.getByLabel("node path", { exact: true })).toBeVisible();
      await expect(runtime.locator('[data-node-source="custom"]').getByLabel("node path", { exact: true })).toBeVisible();
      expect((await runtime.getByLabel("node path", { exact: true }).boundingBox())!.height).toBe(28);
      const after = await rows.evaluateAll((nodes) => nodes.map((node) => ({ height: node.getBoundingClientRect().height, top: node.getBoundingClientRect().top })));
      expect(after.map((row) => row.height)).toEqual(before.map((row) => row.height));
      expect(await details.evaluate((node) => node.getBoundingClientRect().top - node.closest('[data-testid="node-runtime-settings"]')!.getBoundingClientRect().top)).toBeCloseTo(relativeTop, 0);
      await expect(runtime.getByTestId("node-runtime-status")).toHaveCount(1);
      const sourceBox = await runtime.locator('[data-node-source="bundled"]').boundingBox();
      const downloadBox = await runtime.getByLabel("download node runtime").boundingBox();
      expect(downloadBox!.x).toBeGreaterThan(sourceBox!.x + sourceBox!.width / 2);
      expect(downloadBox!.y + downloadBox!.height).toBeLessThanOrEqual(sourceBox!.y + sourceBox!.height);
      await page.screenshot({ path: `screenshots/${scenario}-stable-${width}.png`, animations: "disabled" });
      const system = runtime.locator('[data-node-source="system"] input[type="radio"]');
      if (await system.isEnabled()) {
        await system.check();
        await expect(runtime.getByLabel("node path", { exact: true })).toHaveCount(0);
        expect(await rows.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height))).toEqual([64, 64, 64]);
        await page.screenshot({ path: `screenshots/${scenario}-path-hidden-${width}.png`, animations: "disabled" });
      }
    });
  }
}

test("provider details precede choices, preserve row sizes and keep install actions out of the agent list", async ({ page }) => {
  await gotoScenario(page, "quick-setup-agent");
  const provider = page.getByTestId("provider-settings");
  const methods = provider.getByRole("radiogroup", { name: "how CADRE finds the Codex executable" });
  await expect(methods).toBeVisible();
  await expect.poll(() => methods.locator("[data-configuration-choice]").evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height))).toEqual([64, 64, 64]);
  await expect(methods.locator('[data-configuration-choice="auto"]')).toContainText("0.147.0");
  await expect(methods.locator('[data-configuration-choice="auto"]')).toContainText("/usr/local/bin/codex");
  await expect(provider.getByRole("button", { name: "Update Codex", exact: true })).toBeVisible();
  await expect(provider.getByText(/older than the recommended 0.160.0/)).toBeVisible();
  const details = provider.getByTestId("provider-executable-status");
  const positionBefore = await details.evaluate((node) => node.getBoundingClientRect().top - node.closest('[data-testid="provider-settings"]')!.getBoundingClientRect().top);
  await expect(provider.getByLabel("path to the Codex executable")).toHaveCount(0);
  await methods.getByRole("radio", { name: /^Path/ }).check();
  await expect(provider.getByLabel("path to the Codex executable")).toBeVisible();
  await expect(methods.locator('[data-configuration-choice="path"]').getByLabel("path to the Codex executable")).toBeVisible();
  expect(await methods.locator("[data-configuration-choice]").evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height))).toEqual([64, 64, 64]);
  expect(await details.evaluate((node) => node.getBoundingClientRect().top - node.closest('[data-testid="provider-settings"]')!.getBoundingClientRect().top)).toBeCloseTo(positionBefore, 0);
  const authModes = provider.getByRole("radiogroup", { name: "how Codex sessions authenticate" });
  const authDetails = provider.getByRole("group", { name: "what Codex sessions will use" });
  expect((await details.boundingBox())!.y).toBeLessThan((await methods.boundingBox())!.y);
  expect((await authDetails.boundingBox())!.y).toBeLessThan((await authModes.boundingBox())!.y);
  const list = page.locator('label:has(input[name="setup-vendor"])');
  await expect(list.getByRole("button")).toHaveCount(0);
  await expect(list.filter({ hasText: "Codex" }).getByLabel("Authenticated", { exact: true })).toBeVisible();
  await expect(list.filter({ hasText: "Claude" }).getByLabel("Authenticated", { exact: true })).toHaveCount(0);
  await expect(list.filter({ hasText: "Gemini" })).toContainText("Experimental");
  const gemini = list.filter({ hasText: "Gemini" });
  const badge = gemini.getByText("Experimental", { exact: true });
  expect(await badge.evaluate((node) => getComputedStyle(node).fontSize)).toBe("11px");
  const title = await gemini.locator('span.font-medium').first().boundingBox();
  const badgeBox = await badge.boundingBox();
  expect(badgeBox!.y + badgeBox!.height).toBeLessThanOrEqual(title!.y + title!.height);
  await page.screenshot({ path: "screenshots/quick-setup-agent-reordered.png", animations: "disabled" });
  await methods.getByRole("radio", { name: /^Auto-detect/ }).check();
  await expect(provider.getByLabel("path to the Codex executable")).toHaveCount(0);
  expect(await methods.locator("[data-configuration-choice]").evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height))).toEqual([64, 64, 64]);
  await page.screenshot({ path: "screenshots/quick-setup-agent-path-hidden.png", animations: "disabled" });
});

test("daemon process details come before actions", async ({ page }) => {
  await gotoScenario(page, "quick-setup-complete");
  await page.getByRole("button", { name: "Daemon", exact: true }).click();
  const daemon = page.getByLabel("local daemon", { exact: true });
  const actions = daemon.getByTestId("daemon-actions");
  await expect(actions.getByRole("button", { name: "Connection settings" })).toBeVisible();
  expect((await actions.boundingBox())!.y).toBeGreaterThan((await daemon.getByText("Process ID", { exact: true }).boundingBox())!.y);
  await actions.getByRole("button", { name: "Connection settings" }).click();
  const address = page.getByLabel("daemon url", { exact: true });
  await expect(address).toBeVisible();
  expect((await address.boundingBox())!.y).toBeGreaterThan((await daemon.boundingBox())!.y + (await daemon.boundingBox())!.height);
});

test("custom runtime editors fit a narrow Settings panel in a wide window", async ({ page }) => {
  await gotoScenario(page, "settings-connection-node-runtime");
  await page.locator(".settings-frame").evaluate((node) => { node.style.width = "390px"; });
  const runtime = page.getByTestId("node-runtime-settings");
  await expect(runtime.getByTestId("node-runtime-status")).toBeVisible();
  await runtime.locator('[data-node-source="custom"] input[type="radio"]').check();
  const form = runtime.locator("form");
  const formBox = await form.boundingBox();
  for (const button of await form.getByRole("button").all()) {
    const box = await button.boundingBox();
    expect(box!.y + box!.height).toBeLessThanOrEqual(formBox!.y + formBox!.height);
  }
  expect(await runtime.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
});
