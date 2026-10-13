import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const scenario of ["quick-setup-complete", "settings-connection-node-runtime"]) {
  for (const width of [390, 1280]) {
    test(`${scenario} prefills Path and diagnoses its draft at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await gotoScenario(page, scenario);
      if (scenario === "quick-setup-complete") await page.getByRole("button", { name: "Node runtime", exact: true }).click();
      const runtime = page.getByTestId("node-runtime-settings");
      const details = runtime.getByTestId("node-runtime-status");
      await expect(details).toBeVisible();
      const detected = await details.locator("dd[title]").getAttribute("title");
      const row = runtime.locator('[data-node-source="custom"]');
      const hint = row.getByText("A Node.js you choose on this machine.", { exact: true });
      const title = row.getByText("Path", { exact: true });
      await expect(runtime.getByLabel("node path", { exact: true })).toHaveCount(0);
      expect((await hint.boundingBox())!.x).toBeGreaterThan((await title.boundingBox())!.x);
      expect((await hint.boundingBox())!.y).toBeCloseTo((await title.boundingBox())!.y, 0);
      await runtime.locator('[data-node-source="custom"] input[type="radio"]').check();
      const path = runtime.getByLabel("node path", { exact: true });
      await expect(path).toHaveValue(detected!);
      await expect(path.locator("..").getByTestId("executable-path-version")).toContainText("v22.12.0");
      await expect(path.locator("..").locator('button[type="submit"]')).toHaveCount(0);
      expect((await details.boundingBox())!.y).toBeLessThan((await runtime.getByRole("radiogroup").boundingBox())!.y);
      await expect(details).toContainText("Available");
      await path.fill("/missing/node");
      await expect(details).toContainText("Not checked");
      await expect(details.locator("dd[title]")).toHaveText("/missing/node");
      await expect(details.locator("dd.font-mono").first()).toHaveText("—");
      await expect(path.locator("..").getByTestId("executable-path-version")).toHaveText("—");
      await page.screenshot({ path: `screenshots/${scenario}-path-draft-${width}.png`, animations: "disabled" });
    });
  }
}

test("an installed Bundled source can be selected after opening a Path draft", async ({ page }) => {
  await gotoScenario(page, "settings-node-bundled");
  const runtime = page.getByTestId("node-runtime-settings");
  const bundled = runtime.locator('[data-node-source="bundled"] input[type="radio"]');
  await expect(bundled).toBeChecked();
  await expect(runtime.getByLabel("node path", { exact: true })).toHaveCount(0);
  await runtime.locator('[data-node-source="custom"] input[type="radio"]').check();
  await expect(runtime.getByLabel("node path", { exact: true })).toHaveValue("C:\\Program Files\\nodejs\\node.exe");
  await bundled.check();
  await expect(bundled).toBeChecked();
  await expect(runtime.getByLabel("node path", { exact: true })).toHaveCount(0);
  await expect(runtime.getByTestId("node-runtime-status").locator("dd[title]")).toHaveText("C:\\Users\\you\\.cadre\\node\\node-v22.12.0-win-x64\\node.exe");
  await expect(runtime.getByTestId("node-runtime-status").getByText("Source", { exact: true })).toHaveCount(0);
});
