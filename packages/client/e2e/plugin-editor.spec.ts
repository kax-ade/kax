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
import { openAssetStudio } from "./_plugin-menu.js";
import { gotoScenario, reloadWorkbenchForRestore } from "./_ready";
import { ASSET_STUDIO_FIXTURE_PROJECT_NAME } from "../src/scenarios/assetStudioFixtureConstants.js";

// Wide enough that buddy mode splits the two groups side by side, which is what these cases assert:
// below a 1448px editor area the right group stacks above the chat (`BUDDY_STACK_BELOW_PX`).
test.use({ viewport: { width: 1920, height: 800 } });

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

    await openAssetStudio(page);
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
    await expect(studio.locator('select[aria-label="Existing projects"] option:not([value=""])'))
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
    const previews = pluginFrames(page).contentFrame().locator(".studio2d-thumb img");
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

    await openAssetStudio(page);
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const afterFirst = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    const pluginTabCount = (typeIds: string[]) => typeIds.filter((id) => id === "cadre.pluginEditor").length;
    expect(afterFirst.map((group) => pluginTabCount(group.typeIds)).reduce((a, b) => a + b, 0)).toBe(1);

    await openAssetStudio(page);
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const afterSecond = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(afterSecond.map((group) => pluginTabCount(group.typeIds)).reduce((a, b) => a + b, 0)).toBe(1);
    expect(afterSecond).toEqual(afterFirst);

    // Focused, not merely present: the second click's whole point is bringing it to the front.
    expect((await page.evaluate(() => window.__cadreWorkbench!.activeEditor()))?.typeId).toBe("cadre.pluginEditor");
  });

  test("is brought back by a reload, live, in the group it was in", async ({ page }) => {
    await gotoScenario(page, "buddy-plugin-pane");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await openAssetStudio(page);
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const before = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(before.some((group) => group.typeIds.includes("cadre.pluginEditor"))).toBe(true);
    expect(before).toHaveLength(2);

    // `ForRestore`: the boot opens nothing itself, so whatever comes back came from the persisted
    // layout. The plugin tab comes back the way the file does -- and, its machine and roster being
    // right here, with its frame rather than a placeholder.
    await reloadWorkbenchForRestore(page);
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const after = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(after.filter((group) => group.typeIds.includes("cadre.pluginEditor"))).toHaveLength(1);
    expect(after).toHaveLength(2);
    await expect(pluginFrames(page)).toHaveCount(1);
    await expect(page.locator("[data-cadre-plugin-placeholder]")).toHaveCount(0);
  });

  /**
   * Disabling a plugin revokes its frame immediately, with no reload and no re-read -- and the tab
   * stays, saying so, rather than vanishing (spec §6, D3). `store.setMachinePlugins` is the exact
   * call `Controller.settlePlugins` makes when a real `machine.plugins.result` reports the change;
   * driving it directly is what lets this test flip the switch mid-session without a daemon.
   */
  test("disabling the plugin removes its frame at once and says so in the tab", async ({ page }) => {
    await gotoScenario(page, "buddy-plugin-pane");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await openAssetStudio(page);
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    expect(
      (await page.evaluate(() => window.__cadreWorkbench!.editorLayout()))
        .some((group) => group.typeIds.includes("cadre.pluginEditor")),
    ).toBe(true);

    await expect(pluginFrames(page)).toHaveCount(1);

    await page.evaluate(() => window.__cadreWorkbench!.setMachinePluginEnabled("cadre.asset-studio", false));
    // The authority goes first: no frame, hence no live `MessageChannel`, for a plugin this machine
    // has just turned off. The tab itself stays and explains.
    await expect(pluginFrames(page)).toHaveCount(0);
    const gone = page.locator('[data-cadre-plugin-placeholder="gone"][data-cadre-plugin-reason="disabled"]');
    await expect(gone).toBeVisible();
    await expect(gone.getByRole("button", { name: "Open Plugin Store" })).toBeVisible();
    expect(
      (await page.evaluate(() => window.__cadreWorkbench!.editorLayout()))
        .some((group) => group.typeIds.includes("cadre.pluginEditor")),
    ).toBe(true);

    // Turned back on: the frame returns and the explanation goes.
    await page.evaluate(() => window.__cadreWorkbench!.setMachinePluginEnabled("cadre.asset-studio", true));
    await expect(pluginFrames(page)).toHaveCount(1);
    await expect(page.locator("[data-cadre-plugin-placeholder]")).toHaveCount(0);
    await expect(page.locator("[data-workbench-problem]")).toHaveCount(0);
  });
});
