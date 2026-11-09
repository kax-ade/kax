import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * #1477: an update download that shows its progress, can be cancelled, says why it failed, and
 * offers the version's Releases page for a manual download.
 *
 * The unit tests hold the arithmetic and each state. What only a browser shows is the banner as it
 * really renders and the round trips through it: Cancel settling the pending install, Install and
 * Retry starting a new download (counted on `window.__cadreUpdateInstalls`), and the manual link
 * reaching the platform's opener (recorded on `window.__cadreOpenExternal`).
 *
 * Its own small file: CI shards by file, and nothing here shares stored state.
 */
const RELEASE_PAGE = "https://github.com/AlayaGear/gear-cadre-releases/releases/tag/v0.2.24";

test.describe("app update download", () => {
  test("shows progress, and Cancel stops it and offers the install again", async ({ page }) => {
    await gotoScenario(page, "app-update-downloading");
    const banner = page.getByRole("status", { name: "app update ready" });
    const bar = banner.getByRole("progressbar", { name: "update download progress" });
    await expect(bar).toHaveAttribute("aria-valuenow", "3");
    await expect(banner).toContainText("1.0 MB of 40 MB");
    await expect(banner).toContainText("51 KB/s");
    await expect(banner).toContainText("about 13 min left");

    await banner.getByRole("button", { name: "Cancel" }).click();
    await expect(banner).toContainText("Download cancelled.");
    await expect(bar).toHaveCount(0);

    await banner.getByRole("button", { name: "Install and restart" }).click();
    await expect(bar).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.__cadreUpdateInstalls)).toBe(2);
  });

  test("says unknown when the server sent no size", async ({ page }) => {
    await gotoScenario(page, "app-update-downloading-unknown-size");
    const banner = page.getByRole("status", { name: "app update ready" });
    await expect(banner).toContainText("1.0 MB of unknown size");
    await expect(banner).toContainText("time left unknown");
    await expect(banner.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow", /.*/);
  });

  test("a failure shows its reason and Retry downloads again", async ({ page }) => {
    await gotoScenario(page, "app-update-download-failed");
    const banner = page.getByRole("status", { name: "app update ready" });
    await expect(banner).toContainText("connection reset by peer");
    await banner.getByRole("button", { name: "Retry" }).click();
    await expect.poll(() => page.evaluate(() => window.__cadreUpdateInstalls)).toBe(2);
  });

  test("Download manually opens this version's Releases page", async ({ page }) => {
    await gotoScenario(page, "app-update-download-failed");
    const banner = page.getByRole("status", { name: "app update ready" });
    await banner.getByRole("button", { name: "Download manually" }).click();
    await expect.poll(() => page.evaluate(() => window.__cadreOpenExternal ?? [])).toEqual([RELEASE_PAGE]);
  });
});
