/**
 * The two panel contribution kinds, end to end: a `panelSection` in the Summary card's host-drawn
 * chrome, a `panelView` as a real right-panel tab, and the theme/locale contract both read.
 *
 * The fixture is a package the client owns (`src/scenarios/pluginPanelFixture.ts`) because
 * `plugins/` is a submodule whose PRs live in another repo, and what these cases are about is the
 * *host* half. Its document speaks the bridge protocol directly rather than importing the runtime:
 * a fixture that imported `@cadre/plugin-frame-runtime` would be asserting that repo's behaviour,
 * and what is under test here is what the host must send.
 *
 * The frame writes what it received onto its own DOM, so these read the contract off the document
 * the frame actually built. `contentFrame()` crosses into a frame Playwright drives through CDP
 * rather than through the DOM, so it works on a sandbox with no `allow-same-origin` -- and the
 * sandbox is asserted as unchanged, because the whole point of sending tokens as data is that the
 * boundary was never opened.
 */
import { expect, test } from "./_fixtures.js";
import { gotoScenario, reloadWorkbenchForRestore } from "./_ready.js";

/** The Summary-card section the fixture contributes, as the host labels it. */
const SECTION = "[data-cadre-plugin-section='cadre.panel-fixture:cadre.panel-fixture.commits']";

/** Every sandboxed plugin frame on the page, whichever surface it is in. */
const frames = (page: import("@playwright/test").Page) => page.locator("iframe[title='Fixture commits'], iframe[title='Fixture commit']");

/** The fixture's own root element, inside whichever frame. */
function fixture(page: import("@playwright/test").Page) {
  return page.locator("iframe[title='Fixture commits']").contentFrame().locator("[data-cadre-fixture]");
}

/**
 * Make sure the card is on screen.
 *
 * Waits for the toggle's own answer rather than guessing from the scenario: a wide panel pins the
 * card **open**, so a bare click would close it -- but whether it is open yet depends on the panel
 * having been measured, which a `ResizeObserver` does a frame after the page says it is ready.
 * Reacting to `aria-expanded` is what makes this correct at both ends of that race.
 */
async function openSummary(page: import("@playwright/test").Page): Promise<void> {
  const toggle = page.getByTestId("summary-toggle");
  await expect(toggle).toBeVisible();
  if (await toggle.getAttribute("aria-expanded") !== "true") {
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
  }
  await expect(page.getByTestId("summary-card")).toBeVisible();
}

test.describe("plugin panel section", () => {
  test("draws a section inside the Summary card, in host chrome, and collapses it", async ({ page }) => {
    await gotoScenario(page, "panel-sections");
    await openSummary(page);

    // The host draws the seam, the title row and the icon; the frame is the body only.
    const section = page.locator(SECTION);
    await expect(section).toBeVisible();
    await expect(section.locator("h3")).toContainText("Fixture commits");
    // Drawn after every built-in section, which is the host-fixed rule.
    const ids = await page.locator("[data-summary-section]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-summary-section")));
    expect(ids.at(-1)).toBe("plugin:cadre.panel-fixture:cadre.panel-fixture.commits");

    // A sandboxed frame, in the section, with the sandbox unchanged by any of this.
    const frame = section.locator("iframe");
    await expect(frame).toHaveCount(1);
    await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    await expect(fixture(page)).toBeVisible();

    // `sizeHint: "compact"` is what makes the host draw a collapse control at all.
    const collapse = page.getByTestId("summary-section-toggle-cadre.panel-fixture-cadre.panel-fixture.commits");
    await expect(collapse).toHaveAttribute("aria-expanded", "true");
    await collapse.click();

    // The title row stays and the frame goes: a hidden-but-live frame would keep the MessagePort
    // that is its authority to call host methods.
    await expect(section.locator("h3")).toBeVisible();
    await expect(section.locator("iframe")).toHaveCount(0);
    await expect(collapse).toHaveAttribute("aria-expanded", "false");
    await page.screenshot({ path: "screenshots/plugin-section-collapsed.png" });

    await collapse.click();
    await expect(section.locator("iframe")).toHaveCount(1);
    await page.screenshot({ path: "screenshots/plugin-section-expanded.png" });
  });
});

test.describe("plugin panel view", () => {
  test("opens as a right-panel tab and comes back from a reload", async ({ page }) => {
    await gotoScenario(page, "panel-sections");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    // Opened through the same resolver an editor uses, via the Plugin Store's own action -- whose
    // label names the *plugin*, not the contribution (`workspace.pluginStore.openAria`).
    await page.getByRole("button", { name: "Plugin Store", exact: true }).click();
    await page.getByRole("button", { name: "Open Panel Fixture", exact: true }).click();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const layout = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(layout.flatMap((group) => group.typeIds).filter((id) => id === "cadre.pluginEditor")).toHaveLength(1);
    await expect(frames(page)).toHaveCount(1);
    await page.screenshot({ path: "screenshots/plugin-panel-view.png" });

    // A restored tab comes back through the persisted ref, live -- its machine and roster are here.
    // `reloadWorkbenchForRestore` rather than a bare `reload()`: the scenario has to be re-entered
    // with `restore=1`, and the handle is not published until the page is ready.
    await reloadWorkbenchForRestore(page);
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const after = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
    expect(after.filter((group) => group.typeIds.includes("cadre.pluginEditor"))).toHaveLength(1);
    await expect(page.locator("[data-cadre-plugin-placeholder]")).toHaveCount(0);
    expect(await page.locator("iframe[title='Fixture commit']").count()).toBe(1);
  });

  test("a view declaring `native` is torn down when another tab takes its place, not hidden (#1121)", async ({ page }) => {
    /*
      `native` is an editor's allowance: the pane retains a native frame across tab switches, hidden
      but still holding its `MessagePort` and bridge session, because Godot Play's native view must
      stay connected. A panel view has no such reason, so a view whose roster still says `native`
      (an older daemon's, which the scenario reproduces by handing the roster over raw) must leave
      the DOM when the reader switches away -- the same rule a collapsed section follows above.
    */
    await gotoScenario(page, "panel-view-native");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const view = page.locator("iframe[title='Fixture commit']");

    await page.getByRole("button", { name: "Plugin Store", exact: true }).click();
    await page.getByRole("button", { name: "Open Panel Fixture", exact: true }).click();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(view).toHaveCount(1);
    await expect(view).toBeVisible();

    // Another plugin tab takes the group's active slot. A retained frame would still be in the DOM.
    await page.getByRole("button", { name: "Plugin Store", exact: true }).click();
    await page.getByRole("button", { name: "Open 2D Asset Studio", exact: true }).click();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(page.locator("[data-cadre-plugin-pane] iframe[title='2D Asset Studio']")).toBeVisible();
    await expect(view).toHaveCount(0);
    await page.screenshot({ path: "screenshots/plugin-panel-view-native-switched.png" });

    // Back to the view: a fresh frame, built through the ordinary gate.
    await page.locator(".tabs-container .tab", { hasText: "Fixture commit" }).click();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(view).toHaveCount(1);
    await expect(page.locator("[data-cadre-plugin-pane] iframe[title='2D Asset Studio']")).toHaveCount(0);

    // And closing it leaves nothing behind.
    await page.locator(".tabs-container .tab", { hasText: "Fixture commit" }).getByRole("button", { name: /^Close/ }).click();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(view).toHaveCount(0);
  });

  test("a retained native editor that a roster turns into a panel view loses its hidden frame (#1121)", async ({ page }) => {
    /*
      The other way into the retained path: a tab opened while its contribution *was* a native
      editor, whose package then reports it as a panel view. The retention was granted by the old
      answer, so it must not outlive the new one -- the hidden frame goes when the roster changes,
      not when the reader eventually closes a tab they are not looking at.
    */
    await gotoScenario(page, "panel-view-native");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const view = page.locator("iframe[title='Fixture commit']");
    await page.evaluate(() => window.__cadreWorkbench!.patchMachinePluginContribution("cadre.panel-fixture", "cadre.panel-fixture.commit", { kind: "editor" }));

    await page.getByRole("button", { name: "Plugin Store", exact: true }).click();
    await page.getByRole("button", { name: "Open Panel Fixture", exact: true }).click();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(view).toHaveCount(1);

    // A native editor is retained across the switch: that is the editor's allowance, working.
    await page.getByRole("button", { name: "Plugin Store", exact: true }).click();
    await page.getByRole("button", { name: "Open 2D Asset Studio", exact: true }).click();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(page.locator("[data-cadre-plugin-pane] iframe[title='2D Asset Studio']")).toBeVisible();
    await expect(view).toHaveCount(1);
    await expect(view).toBeHidden();

    // The package now says it is a panel view: the retained frame is torn down at once.
    await page.evaluate(() => window.__cadreWorkbench!.patchMachinePluginContribution("cadre.panel-fixture", "cadre.panel-fixture.commit", { kind: "panelView" }));
    await expect(view).toHaveCount(0);
    await expect(page.locator("[data-cadre-plugin-pane] iframe[title='2D Asset Studio']")).toBeVisible();

    // And coming back builds an ordinary frame.
    await page.locator(".tabs-container .tab", { hasText: "Fixture commit" }).click();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(view).toHaveCount(1);
    await expect(view).toBeVisible();
  });

  test("a native editor turned into a panel view while on screen is rebuilt as an ordinary frame (#1121)", async ({ page }) => {
    // The same transition with the tab showing: the retained frame goes and an ordinary one takes
    // its place at once, so the reader is not left looking at an empty tab -- and the new frame is
    // torn down on the next switch like any panel view's.
    await gotoScenario(page, "panel-view-native");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const view = page.locator("iframe[title='Fixture commit']");
    await page.evaluate(() => window.__cadreWorkbench!.patchMachinePluginContribution("cadre.panel-fixture", "cadre.panel-fixture.commit", { kind: "editor" }));

    await page.getByRole("button", { name: "Plugin Store", exact: true }).click();
    await page.getByRole("button", { name: "Open Panel Fixture", exact: true }).click();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(view).toHaveCount(1);
    await expect(view).toBeVisible();
    const retained = await view.elementHandle();

    await page.evaluate(() => window.__cadreWorkbench!.patchMachinePluginContribution("cadre.panel-fixture", "cadre.panel-fixture.commit", { kind: "panelView" }));
    await expect(view).toHaveCount(1);
    await expect(view).toBeVisible();
    // A different element: the retained one was torn down, not kept.
    expect(await view.evaluate((frame, old) => frame !== old, retained)).toBe(true);

    await page.getByRole("button", { name: "Plugin Store", exact: true }).click();
    await page.getByRole("button", { name: "Open 2D Asset Studio", exact: true }).click();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(page.locator("[data-cadre-plugin-pane] iframe[title='2D Asset Studio']")).toBeVisible();
    await expect(view).toHaveCount(0);
  });

  test("editor tabs still work beside it", async ({ page }) => {
    // The regression this guards: generalising the resolver for `panelView` must not disturb the
    // arm that already worked. Asset Studio is a real `editor` in the bundled roster.
    await gotoScenario(page, "buddy-plugin-pane");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await page.getByRole("button", { name: "Plugin Store", exact: true }).click();
    await page.getByRole("button", { name: "Open 2D Asset Studio", exact: true }).click();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(page.locator("[data-cadre-plugin-pane] iframe[title='2D Asset Studio']")).toBeVisible();
  });
});

test.describe("the declared-permission gate on the data family", () => {
  /*
    The fixture declares `permissions: []` and its frame makes exactly one `plugin.data.*` call on
    startup, so this is the whole rule end to end: a real manifest, a real bridge, a real dispatch,
    and a frame that draws what it got back. The unit cases assert the refusal at the session; what
    these add is that the *pane* wires the gate to the frame's own manifest and that the frame can
    see and show the answer -- the two halves a dispatch-only test cannot reach.
  */
  test("a plugin declaring no data permission is refused, and the refusal names the declaration", async ({ page }) => {
    await gotoScenario(page, "panel-sections");
    await openSummary(page);

    const frame = fixture(page);
    await expect(frame).toHaveAttribute("data-cadre-fixture-ready", "true");
    // The frame's own render of the host's answer, which is where a plugin author would meet this.
    const note = frame.locator("[data-cadre-fixture-data]");
    await expect(note).toBeVisible();
    // It names the missing declaration, which is the one refusal here a plugin author can act on:
    // every other reason is about the host's state or the caller's framing, and this one is about
    // the package's own manifest.
    await expect(note).toContainText("data:sessions");
    // And not the generic failure, which is what every other refusal here collapses to: a reader
    // has to be able to tell "you declared nothing" from "the host could not complete this".
    await expect(note).not.toContainText("could not complete this request");
    await page.screenshot({ path: "screenshots/plugin-data-refusal-light.png" });

    // The same refusal under the dark tokens: the note is the *frame's* own text, drawn with tokens
    // the host pushed, so a missing or wrong token would show up here as unreadable copy.
    await page.evaluate(() => window.__cadreWorkbench!.setThemeMode("dark"));
    await expect.poll(() => frame.getAttribute("data-cadre-fixture-mode")).toBe("dark");
    await expect(note).toBeVisible();
    await page.screenshot({ path: "screenshots/plugin-data-refusal-dark.png" });
  });

  test.describe("under a Chinese UI", () => {
    test.use({ locale: "zh-CN" });

    test("the refusal is legible in the other locale, and is the host's own words", async ({ page }) => {
      /*
        The refusal is written by the **host**, not by the frame and not from the i18n catalogue —
        there is no string a plugin author could be shown in their own language for a rule enforced
        in the bridge, and the person who needs it is a developer reading their own console. What
        this case checks is that it does not depend on the interface locale: a frame in a zh-CN host
        gets the same sentence, which is what makes it worth documenting as the thing to search for.
      */
      await gotoScenario(page, "panel-sections");
      await openSummary(page);

      const frame = fixture(page);
      await expect(frame).toHaveAttribute("data-cadre-fixture-ready", "true");
      await expect(frame).toHaveAttribute("data-cadre-fixture-locale", "zh-CN");
      const note = frame.locator("[data-cadre-fixture-data]");
      await expect(note).toBeVisible();
      await expect(note).toContainText("data:sessions");
      await page.screenshot({ path: "screenshots/plugin-data-refusal-zh-CN.png" });
    });
  });

  test("the same frame renders normally otherwise, so the refusal is the only thing the gate changed", async ({ page }) => {
    // The gate is the data family's and nothing else's: a plugin with no data permission still gets
    // its frame, its tokens and its own methods. This is the case that would catch a gate written
    // too broadly -- at the bridge rather than at the family.
    await gotoScenario(page, "panel-sections");
    await openSummary(page);

    const frame = fixture(page);
    await expect(frame).toHaveAttribute("data-cadre-fixture-ready", "true");
    expect(await frame.getAttribute("data-cadre-fixture-plugin")).toBe("cadre.panel-fixture");
    expect(await frame.getAttribute("data-cadre-fixture-mode")).toBe("light");
    await expect(frame).toContainText("panel fixture");
  });
});

test.describe("the frame theme and locale contract", () => {
  test("a frame starts with the host's tokens, and a theme switch pushes new ones", async ({ page }) => {
    await gotoScenario(page, "panel-sections");
    await openSummary(page);

    const frame = fixture(page);
    await expect(frame).toHaveAttribute("data-cadre-fixture-ready", "true");
    const light = await frame.getAttribute("data-cadre-fixture-background");
    expect(light).toMatch(/^#/);
    // The token set is the design system's, not the host's whole computed style.
    expect(await frame.getAttribute("data-cadre-fixture-mode")).toBe("light");
    expect(await frame.getAttribute("data-cadre-fixture-radius")).not.toBe("");
    expect(await frame.getAttribute("data-cadre-fixture-font")).not.toBe("");
    expect(await frame.getAttribute("data-cadre-fixture-body-size")).toBe("0.875rem");

    // Switch the theme the way the app does, then wait for the push. `applyTheme` rewrites the
    // document; the frame is an opaque origin and can only learn about it from the host.
    await page.evaluate(() => window.__cadreWorkbench!.setThemeMode("dark"));
    await expect.poll(() => frame.getAttribute("data-cadre-fixture-mode")).toBe("dark");
    expect(await frame.getAttribute("data-cadre-fixture-background")).not.toBe(light);
    await page.screenshot({ path: "screenshots/plugin-section-dark.png" });

    await page.evaluate(() => window.__cadreWorkbench!.setThemeMode("light"));
    await expect.poll(() => frame.getAttribute("data-cadre-fixture-mode")).toBe("light");
  });

  /**
   * A frame's locale follows the host's, without a reopen.
   *
   * The host language here is the *browser's*: `i18n/bootstrap` follows it while the setting is
   * `system`, and it is what `documentElement.lang` carries -- which is what a fresh grant reads and
   * what pushes a change. The defect this is the test for is in the runtime's own doc comment
   * ("reopen the pane after changing the host language"), so no reopen happens anywhere here.
   */
  test.describe("under a Chinese UI", () => {
    test.use({ locale: "zh-CN" });

    test("a locale change reaches a running frame without a reopen", async ({ page }) => {
      await gotoScenario(page, "panel-sections");
      await openSummary(page);

      const frame = fixture(page);
      await expect(frame).toHaveAttribute("data-cadre-fixture-ready", "true");
      // The locale the host document had when this frame was granted.
      expect(await frame.getAttribute("data-cadre-fixture-locale")).toBe("zh-CN");
      // Shot *before* the switch: a screenshot taken after it could not show the Chinese UI the
      // case is about, and the harness requires both locales to be looked at.
      await page.screenshot({ path: "screenshots/plugin-section-zh-CN.png" });

      await page.evaluate(() => window.__cadreWorkbench!.setLocale("en"));
      await expect.poll(() => frame.getAttribute("data-cadre-fixture-locale")).toBe("en");
      expect(await frame.getAttribute("data-cadre-fixture-locale-pushes")).toBe("1");
      // Still the same frame: the push rides the port the frame already holds, rather than the
      // frame being rebuilt with a new grant.
      await expect(frame).toHaveAttribute("data-cadre-fixture-ready", "true");
    });
  });
});
