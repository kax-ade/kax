import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **A stopped engine is said in the sidebar, where nothing used to say it.**
 *
 * `DaemonUnavailable` covers the editor only when the *local* context is active; in a relay
 * workspace a dead local engine drew nothing anywhere. The unit tests hold the states and the copy.
 * What only a browser can answer is that the notice sits in the real notice stack beside the other
 * engine banners, that its Start reaches the daemon seam the scenario records, and that the notice
 * *clears itself* once the probe that follows reports the engine running — which is the whole loop a
 * reader experiences, and which no jsdom test drives because it crosses the daemon hook's poll.
 *
 * Its own small file: CI shards by file, and nothing here shares stored state.
 */
test.describe("daemon stopped notice", () => {
  test("says the engine is not running, and Start brings it up and clears the notice", async ({ page }) => {
    await gotoScenario(page, "daemon-stopped-notice");

    const notice = page.getByRole("alert", { name: "the engine on this machine is not running" });
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("isn't running");

    await notice.getByRole("button", { name: "Start engine" }).click();
    // The seam recorded the verb the button promised…
    await expect.poll(() => page.evaluate(() => window.__cadreDaemonCalls ?? [])).toContain("start");
    // …and the fixture's start answers `running`, so the next status clears the banner on its own.
    await expect(notice).toHaveCount(0);
  });

  test("shows a failed start's reason and offers the route to Settings", async ({ page }) => {
    await gotoScenario(page, "daemon-failed-notice");
    const notice = page.getByRole("alert", { name: "the engine on this machine is not running" });
    await expect(notice).toContainText("failed to start");
    await expect(notice).toContainText("pid 4242");
    await expect(notice.getByRole("button", { name: "Open settings" })).toBeVisible();
  });

  test("Dismiss hides it (the episode reset is the unit test's)", async ({ page }) => {
    await gotoScenario(page, "daemon-stopped-notice");
    const notice = page.getByRole("alert", { name: "the engine on this machine is not running" });
    await expect(notice).toBeVisible();
    await notice.getByRole("button", { name: "Dismiss" }).click();
    await expect(notice).toHaveCount(0);
  });
});
