/**
 * The plugin editor tab, end to end: opened from the session header, coexisting with a file in
 * buddy mode's right group rather than adding a third column, focused rather than duplicated on a
 * second click, surviving a reload, and closed the instant its plugin is disabled.
 *
 * The security surface (bridge identity/allowlist/size/expiry/nonce, URI parse/build, serializer
 * restoration and the roster's tri-state load rule) is unit-tested in `pluginBridge.test.ts`,
 * `pluginPane.test.ts` and `pluginEditorInput.test.ts` -- a real browser adds nothing to those,
 * which do not need one. What only a real workbench can show is layout: which group a tab lands
 * in, whether a second click makes a second tab, and whether the editor part's own restore honours
 * the serializer.
 *
 * One thing every case here does assert that the unit tests cannot: the **frame**. A tab existing
 * and a tab being allowed to load are two separate decisions since the roster went tri-state (see
 * `pluginPane.ts`), so counting tabs alone would now pass in a build that granted a sandboxed
 * iframe to a plugin whose machine had never answered -- or in one that granted none at all.
 */
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { gotoScenario, reloadWorkbenchForRestore } from "./_ready";
import { ASSET_STUDIO_FIXTURE_PROJECT_NAME } from "../src/scenarios/assetStudioFixture.js";

/** Every sandboxed plugin frame currently in the page -- the load half of the tri-state contract. */
function pluginFrames(page: Page): Locator {
  return page.locator("[data-cadre-plugin-pane] iframe");
}

test.describe("plugin editor tab", () => {
  test("opens beside an already-open file, in the same group -- not a third column", async ({ page }) => {
    /*
      Every console error and every uncaught exception the page produces, collected from before the
      first navigation. The preview path is the reason: a `blob:` URL minted in the *host* page and
      handed to this sandboxed frame renders nothing and says so only here -- "Not allowed to load
      local resource: blob:http://..." -- with a DOM that still has two `<img>` elements in it and a
      layout that still passes every assertion below. A broken image is invisible to `toBeVisible`,
      so the console is the surface that catches it.
    */
    const consoleErrors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("pageerror", (error) => consoleErrors.push(error.message));

    await gotoScenario(page, "buddy-plugin-pane");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    // The file `openFile` seeded, alone in the right group -- the state before Asset Studio is
    // ever asked for, and the baseline the "no third column" claim is measured against.
    const before = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(before).toHaveLength(2);
    expect(before[0]!.typeIds).toEqual(["cadre.sessionEditor"]);
    expect(before[1]!.typeIds).not.toContain("cadre.sessionEditor");
    expect(before[1]!.typeIds).not.toContain("cadre.pluginEditor");
    expect(before[1]!.typeIds).toHaveLength(1);

    await page.getByRole("button", { name: "Asset Studio" }).click();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    // Still two groups. Asset Studio's tab joined the file's group rather than opening a third.
    const layout = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(layout).toHaveLength(2);
    expect(layout[0]!.typeIds).toEqual(["cadre.sessionEditor"]);
    expect(layout[1]!.typeIds).toContain("cadre.pluginEditor");
    expect(layout[1]!.typeIds).toHaveLength(2);
    // Enabled on this machine, so the tab is allowed to load -- exactly one frame, sandboxed to
    // scripts with no `allow-same-origin`.
    await expect(pluginFrames(page)).toHaveCount(1);
    await expect(pluginFrames(page)).toHaveAttribute("sandbox", "allow-scripts allow-downloads");
    await expect(page.locator("[data-workbench-problem]")).toHaveCount(0);

    /*
      And the document *inside* it, which is the one thing no unit test reaches. `contentFrame()`
      crosses into a frame Playwright drives through CDP rather than through the DOM, so it works
      on a sandbox with no `allow-same-origin` -- and the sandbox stays exactly as asserted above.
      What this proves is the whole chain in one statement: the frame loaded `/asset-studio.html`,
      the handshake transferred a port, `CadreStudioApi` put `listProjects` on the bridge, the
      scenario's fixture answered it, and the studio rendered the project it named.
    */
    const studio = pluginFrames(page).contentFrame().getByTestId("asset-studio");
    await expect(studio).toBeVisible();
    await expect(studio.locator(".project-switcher select option"))
      .toHaveText([ASSET_STUDIO_FIXTURE_PROJECT_NAME]);

    /*
      And the pixels. Both canvas nodes carry a version with a preview, so both render an `<img>`:
      one directly, one inside the spritesheet animation. `naturalWidth > 0` is the only assertion
      that distinguishes a decoded image from an `<img>` pointed at a URL the browser refused --
      the element is present, laid out and "visible" either way.

      This is the whole of the fix, observed from the outside: the bytes cross the bridge as a
      transferred `ArrayBuffer` and the frame mints the `blob:` URL in its own document, so the URL
      the `<img>` loads belongs to the origin the `<img>` runs in.
    */
    const previews = pluginFrames(page).contentFrame().locator(".asset-node-media img");
    await expect(previews).toHaveCount(2);
    await expect.poll(async () => await previews.evaluateAll(
      (images) => images.filter((image) => (image as HTMLImageElement).naturalWidth > 0).length,
    )).toBe(2);

    // Nothing was refused on the way there. Named rather than "no errors at all", so an unrelated
    // warning in some future build does not fail this case for a reason it is not about.
    expect(consoleErrors.filter((text) => /CORS|blocked|local resource/i.test(text))).toEqual([]);
  });

  test("a second click focuses the same tab rather than opening a duplicate", async ({ page }) => {
    await gotoScenario(page, "buddy-plugin-pane");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const action = page.getByRole("button", { name: "Asset Studio" });
    await action.click();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const afterFirst = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    const pluginTabCount = (typeIds: string[]) => typeIds.filter((id) => id === "cadre.pluginEditor").length;
    expect(afterFirst.map((group) => pluginTabCount(group.typeIds)).reduce((a, b) => a + b, 0)).toBe(1);

    await action.click();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const afterSecond = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(afterSecond.map((group) => pluginTabCount(group.typeIds)).reduce((a, b) => a + b, 0)).toBe(1);
    expect(afterSecond).toEqual(afterFirst);

    // Focused, not merely present: the second click's whole point is bringing it to the front.
    expect((await page.evaluate(() => window.__cadreWorkbench!.activeEditor()))?.typeId).toBe("cadre.pluginEditor");
  });

  test("survives a reload, restored by its own serializer", async ({ page }) => {
    await gotoScenario(page, "buddy-plugin-pane");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await page.getByRole("button", { name: "Asset Studio" }).click();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    expect(
      (await page.evaluate(() => window.__cadreWorkbench!.editorLayout()))
        .some((group) => group.typeIds.includes("cadre.pluginEditor")),
    ).toBe(true);

    // `ForRestore`, not an ordinary reload: the scenario re-seeds the plugin as enabled on boot
    // either way, so this is specifically proving the *tab* comes back, not merely that the
    // plugin is still available to open a fresh one.
    await reloadWorkbenchForRestore(page);
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    expect(
      (await page.evaluate(() => window.__cadreWorkbench!.editorLayout()))
        .some((group) => group.typeIds.includes("cadre.pluginEditor")),
    ).toBe(true);

    /*
      And the frame, which is what the pre-seeding still buys. A restored tab is kept while its
      machine's roster is unknown, so the tab count alone no longer distinguishes "restored against
      an enabled roster" from "restored against no roster at all" -- only a loaded frame does, and
      only an enabled roster produces one. `toHaveCount` polls, which is what this needs: the seed
      and the editor part's restore are two independent schedules.
    */
    await expect(pluginFrames(page)).toHaveCount(1);
  });

  /**
   * Item 7's own claim, exercised live: disabling a plugin closes its open tabs immediately, with
   * no reload and no re-read. `store.setMachinePlugins` is the exact call `Controller.settlePlugins`
   * makes when a real `machine.plugins.result` reports the change; driving it directly is what lets
   * this test flip the switch mid-session without a daemon to answer a `machine.plugins.setEnabled`.
   */
  test("disabling the plugin closes its editor tab immediately", async ({ page }) => {
    await gotoScenario(page, "buddy-plugin-pane");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await page.getByRole("button", { name: "Asset Studio" }).click();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    expect(
      (await page.evaluate(() => window.__cadreWorkbench!.editorLayout()))
        .some((group) => group.typeIds.includes("cadre.pluginEditor")),
    ).toBe(true);

    await expect(pluginFrames(page)).toHaveCount(1);

    await page.evaluate(() => window.__cadreWorkbench!.setMachinePluginEnabled("asset-studio", false));
    // The authority goes first and does not wait on the group's close: no frame, hence no live
    // `MessageChannel`, for a plugin this machine has just turned off.
    await expect(pluginFrames(page)).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() =>
        window.__cadreWorkbench!.editorLayout().then((groups) => groups.some((g) => g.typeIds.includes("cadre.pluginEditor"))),
      ))
      .toBe(false);
    // The session and the file (if any) are untouched -- only the plugin's own tab is gone.
    expect(
      (await page.evaluate(() => window.__cadreWorkbench!.editorLayout()))
        .some((group) => group.typeIds.includes("cadre.sessionEditor")),
    ).toBe(true);
    await expect(page.locator("[data-workbench-problem]")).toHaveCount(0);
  });
});
