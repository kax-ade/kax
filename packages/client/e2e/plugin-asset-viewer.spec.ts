/**
 * Asset Viewer 3D end to end: its editor contribution opens from the session header into a
 * sandboxed frame, the frame lists the workspace's models over the bridge (and not the ones under
 * `node_modules`), and it draws them -- a GLB straight from its bytes, and a `.gltf` whose external
 * `.bin` and `.png` came over the bridge too and reached the loader as `data:` URLs, never a fetch.
 * Both models are textured -- the GLB with its PNG embedded in the binary chunk, the `.gltf` with
 * an external one -- so a texture route the CSP refuses shows up as a console violation here.
 *
 * As with the other plugin specs, the frame is the assertion that matters, and the `data-viewer-*`
 * attributes are set by the frame only after the thing they name really happened: `ready` after a
 * frame was drawn (or, with no WebGL, after the list arrived), `model` after a load succeeded.
 */
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { openPluginEditor } from "./_plugin-menu";
import { gotoScenario } from "./_ready";

const FRAME = "[data-cadre-plugin-pane] iframe";
const CRATE = "assets/models/crate.glb";
const ROBOT = "assets/models/robot/robot.gltf";

function frame(page: Page): Locator {
  return page.locator(FRAME);
}

/** Open the scenario and the viewer; collect every CSP refusal the page reports meanwhile. */
async function openViewer(page: Page): Promise<{ viewer: Locator; violations: string[] }> {
  const violations: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && /Content Security Policy|Refused to/.test(message.text())) violations.push(message.text());
  });
  await gotoScenario(page, "buddy-asset-viewer-3d");
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
  await openPluginEditor(page, "Asset Viewer 3D");
  await expect(frame(page)).toHaveCount(1);
  const viewer = frame(page).contentFrame().getByTestId("asset-viewer");
  await expect(viewer).toHaveAttribute("data-viewer-ready", "1");
  return { viewer, violations };
}

test.describe("plugin asset viewer 3d", () => {
  test("opens in a scripts-only frame and lists the workspace's models, skipping node_modules", async ({ page }) => {
    const { viewer, violations } = await openViewer(page);
    // Scripts only: a viewer reads models and draws them; it saves nothing.
    await expect(frame(page)).toHaveAttribute("sandbox", "allow-scripts");
    expect(await frame(page).getAttribute("src")).toBeNull();

    await expect(viewer).toHaveAttribute("data-viewer-files", "2");
    const items = frame(page).contentFrame().getByRole("option");
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toContainText(CRATE);
    await expect(items.nth(1)).toContainText(ROBOT);
    await expect(frame(page).contentFrame().getByText("skip.glb")).toHaveCount(0);
    expect(violations).toEqual([]);
  });

  test("draws the first model on open, from bytes that crossed the bridge", async ({ page }) => {
    const { viewer, violations } = await openViewer(page);
    if ((await viewer.getAttribute("data-viewer-gl")) === "unavailable") {
      // No WebGL on this runner: the frame says so instead of pretending, and still listed the files.
      await expect(frame(page).contentFrame().locator(".status")).toContainText(/WebGL/);
      return;
    }
    await expect(viewer).toHaveAttribute("data-viewer-model", CRATE);
    const stats = frame(page).contentFrame().getByTestId("asset-viewer-stats");
    await expect(stats).toContainText("12 triangles");
    // The embedded PNG, decoded and bound: a texture the loader could not load would be absent here.
    await expect(stats).toContainText("1 textures");
    expect(violations).toEqual([]);
  });

  test("loads a .gltf whose external buffer is a sibling read over the bridge", async ({ page }) => {
    const { viewer, violations } = await openViewer(page);
    if ((await viewer.getAttribute("data-viewer-gl")) === "unavailable") return;
    await frame(page).contentFrame().getByRole("option", { name: new RegExp(ROBOT.replaceAll(".", "\\.")) }).click();
    await expect(viewer).toHaveAttribute("data-viewer-model", ROBOT);
    await expect(viewer).not.toHaveAttribute("data-viewer-error", /.+/);
    await expect(frame(page).contentFrame().getByRole("option", { selected: true })).toContainText(ROBOT);
    await expect(frame(page).contentFrame().getByTestId("asset-viewer-stats")).toContainText("1 textures");
    // The page heard both loads land, in order, through the frame's own report.
    expect(await page.evaluate(() => window.__cadreAssetViewerFixture?.rendered.map((report) => [report.model, report.ok]))).toEqual([
      ["assets/models/crate.glb", true],
      ["assets/models/robot/robot.gltf", true],
    ]);
    expect(violations).toEqual([]);
  });
});
