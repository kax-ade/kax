import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const name of ["2D Asset Studio", "UI Studio", "3D Asset Studio"]) {
  test(`${name} opens without a chat and repeated clicks focus the same tab`, async ({ page }) => {
    await gotoScenario(page, "plugin-sidebar-standalone");
    const sidebar = page.getByRole("region", { name: "Plugins", exact: true });
    await sidebar.getByRole("button", { name: `Open ${name}`, exact: true }).click();
    const frame = page.locator(`[data-cadre-plugin-pane] iframe[title="${name}"]`);
    await expect(frame).toBeVisible();
    await expect(page.locator("[data-cadre-plugin-context]:visible")).toHaveText("Studio Workstation · C:/work/cadre");
    const view = frame.contentFrame();
    if (name === "2D Asset Studio") {
      await expect(view.getByTestId("asset-studio")).toBeVisible();
      await expect(view.locator('select[aria-label="Existing projects"] option:not([value=""])')).not.toHaveCount(0);
    } else if (name === "UI Studio") {
      await expect(view.locator(".gac-root")).toBeVisible();
      await expect(view.getByRole("heading", { name: "Gameplay HUD" })).toBeVisible();
    } else {
      const viewer = view.getByTestId("3d-previewer");
      await expect(viewer).toHaveAttribute("data-pbr-ready", "1");
      await view.getByRole("option", { name: /assets\/models\/robot\/robot.gltf/ }).click();
      await expect(viewer).toHaveAttribute("data-pbr-resources", "2");
      await expect(viewer).not.toHaveAttribute("data-pbr-error", /.+/);
    }
    await sidebar.getByRole("button", { name: `Open ${name}`, exact: true }).click();
    const tabs = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(tabs.flatMap((group) => group.typeIds).filter((type) => type === "cadre.pluginEditor")).toHaveLength(1);
    await expect(page.getByRole("region", { name: "chats", exact: true }).getByRole("button", { name: /open session/ })).toHaveCount(0);
  });
}
