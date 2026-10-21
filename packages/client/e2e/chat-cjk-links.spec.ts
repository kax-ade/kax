/**
 * Links in a Chinese reply on a Windows machine, in a real browser (#1374, #1375, #1378).
 *
 * The parsing rules are unit-tested (`markdown/linkBoundaries.test.tsx`, `filePaths.test.ts`). What
 * only this can settle is the seam those tests mock: that the image is read through the workbench's
 * filesystem at the path the author wrote, and that pressing an image path opens the image preview
 * in buddy mode's right group rather than a text editor.
 *
 * `serial` because the buddy case persists its editor layout, which the other case must not inherit.
 */
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

test.describe.serial("links in a Chinese reply", () => {
  test("each link ends where its address or path ends", async ({ page }) => {
    // Tall enough for the whole reply, so the capture at the end shows every link at once.
    await page.setViewportSize({ width: 1280, height: 1300 });
    await gotoScenario(page, "session-cjk-links");

    const address = page.locator('a[data-markdown-link="external"]');
    await expect(address).toHaveCount(1);
    await expect(address).toHaveAttribute("href", "http://127.0.0.1:56885/");
    await expect(page.locator("strong", { has: address })).toHaveCount(1);

    // The `\.tools` folder survived, so the image was found and drawn.
    await expect(page.locator("[data-chat-image=ready]")).toHaveCount(1);

    await expect(page.locator('[data-cadre-file-link="C:/work/cadre/games/rust-town/art/walk_loop.gif"]')).toHaveText(
      "games\\rust-town\\art\\walk_loop.gif",
    );
    await expect(page.locator('[data-cadre-file-link="C:/work/cadre/games/rust-town/README.md"]')).toHaveText(
      "games/rust-town/README.md",
    );

    // The deleted image says where it was looked for.
    await expect(page.locator("[data-chat-image=error] [data-chat-image-path]")).toHaveText(
      "C:/work/cadre/.tools/archive/old-shot.png",
    );

    await page.screenshot({ path: "screenshots/session-cjk-links-top.png", animations: "disabled" });
  });

  test("an image path opens the image preview in the right group", async ({ page }) => {
    await gotoScenario(page, "buddy-image-link");
    await expect(page.locator(".editor-group-container")).toHaveCount(1);

    const link = page.locator('[data-cadre-file-link="C:/work/cadre/games/rust-town/art/walk_loop.gif"]');
    await expect(link).toHaveCount(1);
    await link.click();

    await expect(page.locator(".editor-group-container")).toHaveCount(2);
    const pane = page.locator("[data-cadre-image-pane]");
    await expect(pane).toHaveCount(1);
    await expect(pane.locator("[data-image-pane-img]")).toBeVisible();
    await expect(page.locator(".tabs-container .tab", { hasText: "walk_loop.gif" })).toHaveCount(1);
  });
});
