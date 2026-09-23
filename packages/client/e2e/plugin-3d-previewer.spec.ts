/** cadre.3d-previewer through the product plugin frame, filesystem bridge, and upstream renderer. */
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { openPluginEditor } from "./_plugin-menu.js";
import { gotoScenario } from "./_ready.js";

const FRAME = "[data-cadre-plugin-pane] iframe";
const CRATE = "assets/models/crate.glb";
const ORBIT = "assets/examples/01-orbital-engine.glb";
const ROBOT = "assets/models/robot/robot.gltf";

function frame(page: Page): Locator {
  return page.locator(FRAME);
}

async function openViewer(page: Page): Promise<{ viewer: Locator; violations: string[] }> {
  const violations: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && /Content Security Policy|Refused to/.test(message.text())) {
      violations.push(message.text());
    }
  });
  await gotoScenario(page, "buddy-3d-previewer");
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
  await openPluginEditor(page, "3D Asset Studio");
  await expect(frame(page)).toHaveCount(1);
  const viewer = frame(page).contentFrame().getByTestId("3d-previewer");
  await expect(viewer).toHaveAttribute("data-pbr-ready", "1");
  return { viewer, violations };
}

test.describe("cadre.3d-previewer plugin", () => {
  test("opens in a scripts-only frame and lists models without entering ignored directories", async ({ page }) => {
    const { viewer, violations } = await openViewer(page);
    await expect(frame(page)).toHaveAttribute("sandbox", "allow-scripts");
    expect(await frame(page).getAttribute("src")).toBeNull();

    await expect(viewer).toHaveAttribute("data-pbr-files", "5");
    const items = frame(page).contentFrame().getByRole("listbox").getByRole("option");
    await expect(items).toHaveCount(5);
    await expect(items.nth(0)).toContainText(ORBIT);
    await expect(items.nth(3)).toContainText(CRATE);
    await expect(items.nth(4)).toContainText(ROBOT);
    await expect(frame(page).contentFrame().getByText("skip.glb")).toHaveCount(0);
    expect(violations).toEqual([]);
  });

  test("draws the first model with upstream PBR controls and a bridged HDR environment", async ({ page }) => {
    const { viewer, violations } = await openViewer(page);
    await expect(viewer).toHaveAttribute("data-pbr-model", ORBIT);
    await expect(viewer.locator("canvas")).toBeVisible();
    await expect(viewer.locator(".pbr-render-modes [data-mode]")).toHaveCount(8);
    await expect(viewer.locator(".pbr-render-envs [data-env]")).toHaveCount(6);
    const studio = viewer.locator('[data-env="studio"]');
    await expect.poll(async () => studio.evaluate((button) => button.style.background)).toContain("99, 142, 255");
    await viewer.locator('[data-mode="wireframe"]').click();
    await expect(viewer.locator('[data-mode="wireframe"]')).toHaveCSS("color", "rgb(255, 255, 255)");
    expect(violations).toEqual([]);
  });

  for (const [imagePath, imageFallback] of [
    ["ImageBitmapLoader", false],
    ["older-WebKit img fallback", true],
  ] as const) {
    test(`loads a glTF and its external buffer and texture over the byte bridge with ${imagePath}`, async ({ page }) => {
      if (imageFallback) {
        // A missing texture still leaves a canvas behind, so force and measure the separate path
        // three.js uses when createImageBitmap is absent (notably older WebKit).
        await page.addInitScript(() => {
          Object.defineProperty(globalThis, "createImageBitmap", { value: undefined, configurable: true });
        });
      }
      const { viewer, violations } = await openViewer(page);
      await frame(page).contentFrame().getByRole("option", { name: new RegExp(ROBOT.replaceAll(".", "\\.")) }).click();
      await expect(viewer).toHaveAttribute("data-pbr-model", ROBOT);
      await expect(viewer).not.toHaveAttribute("data-pbr-error", /.+/);
      await expect(viewer).toHaveAttribute("data-pbr-resources", "2");
      await expect(viewer.locator("canvas")).toBeVisible();
      await expect(frame(page).contentFrame().getByRole("listbox").getByRole("option", { selected: true })).toContainText(ROBOT);
      expect(await page.evaluate(() => window.__cadreThreeDPreviewerFixture?.rendered.map((report) => [report.model, report.ok]))).toEqual([
        [ORBIT, true],
        [ROBOT, true],
      ]);
      expect(violations).toEqual([]);
    });
  }
});
