import { openPluginEditor } from "./_plugin-menu.js";
import { mkdirSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { SCENARIO_IDS } from "../src/scenarios/registry";
import { gotoScenario } from "./_ready";
import { openSummaryCard } from "./_summary";

test.beforeAll(() => {
  mkdirSync("screenshots", { recursive: true });
});

test("captures remote file picker and session Files", async ({ page }) => {
  await gotoScenario(page, "remote-file-picker");
  await expect(page.getByRole("option", { name: /notes.txt/ })).toBeVisible();
  await page.screenshot({ path: "screenshots/remote-file-picker.png", animations: "disabled" });
  await gotoScenario(page, "session-files");
  await page.getByRole("button", { name: "Files", exact: true }).click();
  await expect(page.getByRole("option", { name: /README.md/ })).toBeVisible();
  await page.screenshot({ path: "screenshots/session-files.png", animations: "disabled" });
});

for (const width of [390, 1280]) {
  for (const mode of ["light", "dark"]) {
    test(`captures godot-pacing-${mode}-${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 1100 });
      await gotoScenario(page, "buddy-game-preview", { query: { mode } });
      const frame = page.locator('iframe[title="Game Preview"]').contentFrame();
      await frame.getByRole("button", { name: "Read pace targets", exact: true }).click();
      await expect(frame.locator(".pacing-status")).toContainText("Authored targets");
      await frame.getByRole("button", { name: "Measure three profiles", exact: true }).click();
      await expect(frame.locator(".pacing-status")).toContainText("Completed");
      await frame.locator(".preview-pacing").scrollIntoViewIfNeeded();
      await page.screenshot({ path: `screenshots/godot-pacing-${mode}-${width}.png`, animations: "disabled" });
    });
  }
}

for (const width of [390, 1280]) {
  for (const theme of ["light", "dark"]) {
    test(`captures effort-panel-${theme}-${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await gotoScenario(page, "session-model-picker-endpoint", { query: { mode: theme } });
      await page.keyboard.press("Escape");
      await page.getByTestId("composer-model").click();
      await page.getByRole("slider").press("End");
      await page.screenshot({ path: `screenshots/effort-panel-${theme}-${width}.png`, animations: "disabled" });
      await page.locator(".effort-panel").getByRole("button", { name: "Sonnet", exact: true }).click();
      await expect(page.getByRole("option", { selected: true })).toHaveAccessibleName("Sonnet");
      await expect(page.getByRole("option", { selected: true })).toBeFocused();
      await page.screenshot({ path: `screenshots/model-list-${theme}-${width}.png`, animations: "disabled" });
      const area = await page.locator(".model-provider-columns").boundingBox();
      await page.mouse.move(area!.x + 15, area!.y + 15);
      await page.screenshot({ path: `screenshots/model-provider-hover-${theme}-${width}.png`, animations: "disabled" });
    });
  }
}

for (const width of [390, 1280]) {
  test(`captures session-rounds-lazy-${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "session-rounds-lazy");
    await expect(page.locator("[data-round-dot]")).toHaveCount(40);
    await expect(page.locator("[data-round]")).toHaveCount(12);
    await page.screenshot({ path: `screenshots/session-rounds-lazy-${width}.png`, animations: "disabled" });
  });
  test(`captures provider-fork-${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "provider-fork-buddy");
    await page.getByTestId("composer-model").click();
    if (await page.locator(".effort-panel").count()) await page.locator(".effort-panel").getByRole("button").last().click();
    const area = await page.locator(".model-provider-columns").boundingBox();
    await page.mouse.move(area!.x + 15, area!.y + 15);
    await page.getByRole("navigation").getByRole("button", { name: "Codex", exact: true }).click();
    await page.getByRole("option").first().click();
    await expect(page.getByRole("dialog", { name: "Switch provider", exact: true })).toBeVisible();
    await page.screenshot({ path: `screenshots/provider-fork-confirm-${width}.png`, animations: "disabled" });
    await page.getByRole("button", { name: "Switch provider", exact: true }).click();
    await expect(page.getByTestId("provider-fork-draft")).toBeVisible();
    if (width === 390) await gotoScenario(page, "provider-fork-draft-narrow");
    await page.screenshot({ path: `screenshots/provider-fork-draft-${width}.png`, animations: "disabled" });
  });
  test(`captures session-activity-${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "session-log-levels-default");
    const summary = page.locator("[data-session-summary]");
    await summary.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `screenshots/session-activity-${width}.png`, animations: "disabled" });
  });
  for (const id of ["session-ui-polish", "session-ui-polish-offline", "session-process-version", "session-partial-reply"]) {
    test(`captures ${id}-${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await gotoScenario(page, id);
      await expect(page.getByTestId("composer-model")).toBeVisible();
      await page.screenshot({ path: `screenshots/${id}-${width}.png`, animations: "disabled" });
    });
  }
}

for (const width of [390, 640]) {
  test(`captures settings-node-format-${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "settings-connection-node-runtime");
    await page.getByTestId("node-runtime-status").waitFor();
    await page.screenshot({ path: `screenshots/settings-node-format-${width}.png` });
    await page.locator('[data-node-source="custom"]').getByRole("radio").check();
    await page.screenshot({ path: `screenshots/settings-node-path-${width}.png` });
  });
}

for (const [locale, menuName, filterName] of [
  ["en", "Projects menu", "Hide projects with no local folder"],
  ["ja", "プロジェクトメニュー", "本機フォルダーなしを隠す"],
  ["zh-CN", "项目菜单", "隐藏本机无文件夹的项目"],
] as const) {
  test.describe(locale, () => {
    test.use({ locale });
    test("captures the Projects sidebar menu", async ({ page }) => {
      await gotoScenario(page, "start-page-local-upgraded");
      await page.getByRole("button", { name: menuName, exact: true }).click();
      const label = page.getByRole("menuitemcheckbox", { name: filterName }).getByText(filterName, { exact: true });
      await expect(label).toHaveCSS("white-space", "nowrap");
      await expect.poll(() => label.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      const suffix = locale === "en" ? "" : `-${locale}`;
      await page.screenshot({ path: `screenshots/sidebar-projects-menu${suffix}.png` });
    });
  });
}

test("captures the project card on the New chat shortcut", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  const group = page.getByRole("group", { name: "cadre", exact: true });
  await group.getByRole("button", { name: "New chat in cadre" }).hover();
  await expect(page.getByRole("dialog", { name: "cadre project details" })).toBeVisible();
  await page.screenshot({ path: "screenshots/sidebar-project-card-shortcut.png" });
});

for (const width of [720, 1280]) {
  test(`captures session-card-selection-${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "sidebar-default");
    const row = page.getByRole("button", { name: /^open session Fix the transport race/ });
    await row.getByText("Fix the transport race", { exact: true }).hover();
    const card = page.getByRole("dialog", { name: "details for Fix the transport race", exact: true });
    await expect(card).toBeVisible();
    await card.locator("[data-session-card-title]").click({ clickCount: 3 });
    await page.screenshot({ path: `screenshots/session-card-selection-${width}.png` });
  });
}

/**
 * Wait for every plugin's artwork to stop changing.
 *
 * A roster entry draws from one of three sources (`components/pluginIcon.tsx`): the glyph its
 * manifest names, which is art this build already ships and paints immediately; the package's own
 * icon file, a `blob:` image minted a tick or two after first paint from bytes `readPluginAsset`
 * fetches; or a fallback for the contribution kind. Only the middle one arrives late, so that is the
 * only one worth waiting for -- and it is `data-cadre-icon="pending"` until it resolves either way.
 *
 * Waiting for a `blob:` image instead would hang on every scenario whose packages name a glyph,
 * which is most of them: the bundled roster sets no `iconFile` at all.
 */
async function settlePluginIcons(page: Page): Promise<void> {
  await expect(page.locator('[data-cadre-icon="pending"]')).toHaveCount(0);
}

for (const id of SCENARIO_IDS) {
  test(`captures ${id}`, async ({ page }) => {
    await gotoScenario(page, id);
    await settlePluginIcons(page);
    // CSS masks are outside document.images; wait for their assets before capturing pixels.
    await page.evaluate(async () => {
      const urls = new Set([...document.querySelectorAll("[data-provider-icon]")].map((el) => getComputedStyle(el).maskImage.match(/url\("?([^")]+)/)?.[1]).filter((url): url is string => !!url));
      await Promise.all([...document.querySelectorAll<HTMLImageElement>("img[data-provider-icon]")].map((icon) => icon.decode()));
      await Promise.all([...urls].map(async (url) => {
        const icon = new Image();
        icon.src = url;
        await icon.decode();
      }));
    });
    /*
      The git panel plugin's section, and **the viewport comes first** (it was after the generic
      capture, so `${id}.png` was shot at the inherited 1280px -- below the Summary card's own
      1448px breakpoint, so the card the scenario exists to show was not in it at all).

      The wait is here for the same reason: `data-scenario-ready` covers the workbench, the parts and
      the loading markers, and a plugin section is none of those -- it is an iframe inside the card,
      created once the pane's roster settles. Without waiting on the frame's own root the capture is
      a photograph of the space the panel will occupy.
    */
    if (id.startsWith("plugin-git-panel")) {
      /*
        Wide enough for the card at all, and how wide depends on the layout: the `session-*`
        scenarios render the card alone in a wide panel (1500 clears its 1448px breakpoint), while
        the workbench scenario has the chat *and* the card side by side, so the card only appears
        once the whole window is comfortably past it. 1500 shows a workbench scenario with no card
        whatsoever -- which is a capture of the wrong thing, silently.
      */
      await page.setViewportSize({ width: id.endsWith("-workbench") ? 1900 : 1500, height: 1100 });
      const frame = page.locator("[data-cadre-plugin-section='cadre.git-panel:cadre.git-panel.summary'] iframe");
      await frame.contentFrame().locator("[data-testid='git-panel']").waitFor();
    }
    /*
      The Perforce section draws **natively**: its frame is a hidden controller that publishes a
      panel document, so the wait is on the rows the host draws from it, not on the frame's DOM --
      which stays empty and hidden by design. Same width rule as the git workbench above.
    */
    if (id.startsWith("plugin-perforce")) {
      await page.setViewportSize({ width: 1900, height: 1100 });
      await page.locator("[data-cadre-plugin-section='cadre.perforce:cadre.perforce.summary'] [data-testid='plugin-panel-row']").first().waitFor();
    }
    // The notices arrive as their own chunk after the scenario's click; photograph the text, not "Loading...".
    if (id === "settings-about-notices") await page.getByLabel("third-party notices").waitFor();
    if (id.startsWith("coordinated-build-")) await expect(page.frameLocator('iframe[title="Run Game Build"]').getByRole("heading", { name: "Accept a coordinated build", exact: true })).toBeVisible();
    if (id.startsWith("game-build-")) await expect(page.frameLocator('iframe[title="Game Build"]').getByRole("heading", { name: "Prepare game work", exact: true })).toBeVisible();
    // Chat images read asynchronously; photograph the images, not their loading tiles.
    await expect(page.locator("[data-chat-image=loading]")).toHaveCount(0);
    await expect(page.locator("[data-chat-video=loading]")).toHaveCount(0);
    // A video photographs its first frame, not the black box before it has decoded one.
    await page.locator("[data-chat-video-element]").evaluateAll((videos) =>
      Promise.all(videos.map((video) => {
        const element = video as HTMLVideoElement;
        if (element.readyState >= 2) return undefined;
        // A decode failure replaces the element with its error tile, which is worth photographing too.
        return new Promise((done) => {
          element.addEventListener("loadeddata", done, { once: true });
          element.addEventListener("error", done, { once: true });
        });
      })),
    );
    await page.screenshot({ path: `screenshots/${id}.png`, fullPage: false });
    if (id === "machine-settings-providers-codex-file") {
      await page.getByRole("button", { name: "Restart Codex app-server daemon", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "Restart Codex app-server daemon", exact: true })).toBeVisible();
      await page.screenshot({ path: `screenshots/${id}-restart.png`, fullPage: false });
    }
    if (id === "chat-images" || id === "chat-images-dark") {
      await page.locator("[data-turn-summary-section=images] [data-chat-image=ready] button:not([data-chat-image-panel])").nth(1).click();
      await page.locator("[data-lightbox-image]").waitFor();
      await page.screenshot({ path: `screenshots/${id}-lightbox.png`, fullPage: false });
    }
    if (id === "chat-image-row") {
      // The row's lightbox, opened on the middle image: "2 of 3", the arrows to walk the row.
      await page.getByRole("button", { name: "Open Side larger" }).click();
      await page.locator("[data-lightbox-image]").waitFor();
      await page.screenshot({ path: `screenshots/${id}-lightbox.png`, fullPage: false });
    }
    if (id === "chat-media") {
      // The loop toggle pressed, on a hovered video; then the two failure tiles of #1376.
      const video = page.locator("[data-chat-video=ready]").filter({ has: page.getByLabel("Video: playtest") });
      await video.hover();
      await video.getByRole("button", { name: "Loop" }).click();
      await page.screenshot({ path: `screenshots/${id}-loop.png`, fullPage: false });
      await page.locator("[data-chat-video=error]").scrollIntoViewIfNeeded();
      await page.screenshot({ path: `screenshots/${id}-failures.png`, fullPage: false });
      // The GIF's own controls, paused on a frame with Loop on.
      const gif = page.locator("[data-chat-image=ready]").filter({ has: page.locator("[data-chat-gif]") });
      await gif.scrollIntoViewIfNeeded();
      await gif.hover();
      await gif.getByRole("button", { name: "Pause" }).click();
      await page.screenshot({ path: `screenshots/${id}-gif.png`, fullPage: false });
      // The second answer only names its recording; the player follows the paragraph.
      const named = page.locator("[data-cadre-video-mentions] [data-chat-video=ready]");
      await named.scrollIntoViewIfNeeded();
      await named.locator("video").waitFor();
      await page.screenshot({ path: `screenshots/${id}-named.png`, fullPage: false });
    }
    if (id === "session-file-actions" || id === "session-file-actions-remote") {
      // The context menu on a path, then the image's tab action, then the "Run it?" ask.
      const link = page.locator('[data-cadre-file-link="C:/work/cadre/games/rust-town/README.md"]');
      await link.click({ button: "right" });
      await page.locator('[data-cadre-file-actions="C:/work/cadre/games/rust-town/README.md"]').waitFor();
      if (id === "session-file-actions-remote") {
        await page.locator('[data-cadre-file-actions] [data-cadre-file-action="reveal"]').first().hover({ force: true });
        await page.getByRole("tooltip").waitFor();
      }
      await page.screenshot({ path: `screenshots/${id}-link.png`, fullPage: false });
      await page.keyboard.press("Escape");
      if (id === "session-file-actions") {
        await page.locator("[data-chat-image=ready]").first().hover();
        await page.screenshot({ path: `screenshots/${id}-tile.png`, fullPage: false });
        const script = page.locator('[data-cadre-file-link="C:/work/cadre/games/rust-town/run_demo.bat"]');
        await script.click({ button: "right" });
        await page.locator('[data-cadre-file-actions="C:/work/cadre/games/rust-town/run_demo.bat"] [data-cadre-file-action="open"]').click();
        await page.getByRole("dialog").waitFor();
        await page.screenshot({ path: `screenshots/${id}-run.png`, fullPage: false });
      }
    }
    if (id === "buddy-chat-images") {
      const tile = page.locator("[data-turn-summary-section=images] [data-chat-image=ready]").nth(1);
      await tile.hover();
      await page.screenshot({ path: `screenshots/${id}-hover.png`, fullPage: false });
      await tile.locator("[data-chat-image-panel]").click();
      await page.locator("[data-image-pane-img]").waitFor();
      await page.screenshot({ path: `screenshots/${id}-panel.png`, fullPage: false });
    }
    /*
      The git panel plugin's section: **the frame paints after the page is ready.**
      `data-scenario-ready` waits on the workbench, the parts and the loading markers, and a plugin
      section is none of those -- it is an iframe inside the Summary card, and it is created once the
      pane's roster settles. So without an explicit wait the capture fires on a section that has not
      drawn anything, which is exactly the blank the panel's own history is full of. Waiting on the
      frame's own root is what makes this a photograph of the thing rather than of the space it
      will occupy.
    */
    if (id === "plugin-sidebar-standalone") {
      await openPluginEditor(page, "2D Asset Studio");
      await page.locator('iframe[title="2D Asset Studio"]').contentFrame().getByLabel("Pixel canvas", { exact: true }).waitFor();
      await page.screenshot({ path: `screenshots/${id}-opened.png`, fullPage: false });
    }
    if (id === "buddy-godot-play-project") {
      await openPluginEditor(page, "Godot Play");
      await page.locator('iframe[title="Godot Play"]').contentFrame().getByRole("button", { name: "▶ 运行", exact: true }).waitFor();
      await page.screenshot({ path: `screenshots/${id}-opened.png`, fullPage: false });
    }
    if (id.startsWith("plugin-store-")) {
      await page.setViewportSize({ width: 720, height: 800 });
      await page.screenshot({ path: `screenshots/${id}-narrow.png`, fullPage: false });
    }
  });
}

for (const mode of ['light', 'dark']) for (const width of [1920, 800]) {
  test(`captures 2d-studio-${mode}-${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await gotoScenario(page, 'plugin-sidebar-standalone', { query: { mode } });
    await openPluginEditor(page, "2D Asset Studio");
    const view = page.locator('iframe[title="2D Asset Studio"]').contentFrame();
    await view.getByLabel('Pixel canvas', { exact: true }).waitFor();
    await page.screenshot({ path: `screenshots/2d-studio-${mode}-${width}.png` });
    if (width === 800) {
      await view.getByRole('button', { name: 'AI & History', exact: true }).click();
      await page.screenshot({ path: `screenshots/2d-studio-${mode}-${width}-drawer.png` });
    }
  });
}

/*
  The Summary card (#1031) in both themes, each at the width that poses its rule: wide pinned at
  1440, narrow as a popover (the scenario's own 760px pane), and multi-panel at 2800 so that each
  pane is *above* the 1448 breakpoint and it is the second pane alone that keeps both cards hidden.

  The multi-panel width is 2800 rather than the 2400 it was: at 2400 the panes are 1200px each, which
  is below the breakpoint, so the capture would have shown two cards hidden for being too narrow —
  the single-panel rule — instead of hidden for having a neighbour, which is the rule this shot is
  here to show.
*/
for (const mode of ["light", "dark"]) for (const [id, width] of [
  ["session-summary-card-wide", 1440],
  ["session-summary-card-narrow", 1280],
  ["session-summary-card-multi", 2800],
] as const) {
  test(`captures ${id}-${mode}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await gotoScenario(page, id, { query: { mode } });
    await page.screenshot({ path: `screenshots/${id}-${mode}.png`, fullPage: false });
  });
}

/*
  The Subagents section's three states (#1077), in both themes, driven at the real controls rather
  than seeded into the state: the section is a disclosure with no prop behind it, and a hand-built
  open panel would be a picture of markup nobody ships. The card is pinned in a wide panel, so the
  three captures are one page in three states.

  A fourth capture is the fold itself: a section closed by pressing its own title, which is the
  control the owner's bug was about.
*/
for (const mode of ["light", "dark"]) for (const [step, shot] of [
  ["default", "subagents-state-1"],
  ["allRunning", "subagents-state-2"],
  ["all", "subagents-state-3"],
  ["folded", "summary-section-folded"],
] as const) {
  test(`captures ${shot}-${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await gotoScenario(page, "session-subagents-three-states", { query: { mode } });
    const card = page.locator("[data-testid='summary-card']").first();
    await expect(card).toBeVisible();

    if (step === "folded") {
      // The plan section, folded by its title - the owner's "collapse state" bug.
      await card.locator("[data-summary-section='plan'] [data-testid='summary-section-toggle']").click();
      await expect(card.locator("[data-summary-section='plan']")).toHaveAttribute("data-folded", "");
    } else {
      if (step !== "default") {
        await card.getByTestId("summary-subagents-more-running").click();
      }
      if (step === "all") {
        await card.getByTestId("summary-subagents-more-done").click();
      }
    }
    await page.screenshot({ path: `screenshots/${shot}-${mode}.png`, fullPage: false });
  });
}

/*
  A git diff in the Review tab, in both themes: a commit, and one file's uncommitted changes. Opened
  the way the Git plugin's bridge opens one; the card's built-in git rows that used to lead here are
  gone (#1103).
*/
for (const mode of ["light", "dark"]) for (const id of ["buddy-git-commit-review", "buddy-git-change-review"] as const) {
  test(`captures ${id}-${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await gotoScenario(page, id, { query: { mode } });
    await expect(page.locator("[data-cadre-review-pane] [data-review-file]").first()).toBeVisible();
    await page.screenshot({ path: `screenshots/${id}-${mode}.png`, fullPage: false });
  });
}

/**
 * The `cadre.core` section, in both themes and both languages.
 *
 * Four captures, one native panel: light and dark in English, light and dark in Chinese. The scenario is a
 * single id themed by the `mode` query (the `buddy-git-summary` shape) rather than four roster
 * entries, so nothing but the palette and the language can differ between them. Together they cover
 * the host's theme and locale contract for the native document published by Core.
 *
 * Wait for Core's native goals, then scroll the card to its section before capturing it.
 */
for (const mode of ["light", "dark"] as const) {
  test(`captures session-core-summary-${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await gotoScenario(page, "session-core-summary", { query: { mode } });
    await openSummaryCard(page);
    const body = page.locator("[data-cadre-plugin-section='cadre.core:cadre.core.summary'] [data-cadre-native-panel]");
    await expect(body.locator("li[aria-current='step']")).toBeVisible();
    await page.locator("[data-cadre-plugin-section='cadre.core:cadre.core.summary']").scrollIntoViewIfNeeded();
    // **The card, not the page.** At 1600x1000 the section sits below the fold of a card that is
    // ~1368px of scroll, so a full-page shot photographs the chrome above it and nothing else. The
    // card is also the unit a reader compares: the built-in Subagents and Goals sections draw the
    // same script immediately above the plugin's, which is the duplication worth seeing.
    await page.locator("[data-testid='summary-card']").first().screenshot({ path: `screenshots/session-core-summary-${mode}.png` });
  });
}

test.describe("the cadre.core section in Chinese", () => {
  test.use({ locale: "zh-CN" });

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("cadre.settings", JSON.stringify({ locale: "zh-CN" }));
      Object.defineProperty(navigator, "languages", { get: () => ["zh-CN", "zh"], configurable: true });
      Object.defineProperty(navigator, "language", { get: () => "zh-CN", configurable: true });
    });
  });

  /*
    **Light and dark, because "both languages" is not a claim one mode can support.** The pair is the
    combination a layout is likeliest to break in, and a language change that only held in one theme
    would go unseen with a single capture.
  */
  for (const mode of ["light", "dark"] as const) {
    test(`captures session-core-summary-zh-${mode}`, async ({ page }) => {
      await page.setViewportSize({ width: 1600, height: 1000 });
      await gotoScenario(page, "session-core-summary", { query: { mode } });
      await page.waitForFunction(() => document.documentElement.lang === "zh-CN", null, { timeout: 10_000 });
      await openSummaryCard(page);
      const body = page.locator("[data-cadre-plugin-section='cadre.core:cadre.core.summary'] [data-cadre-native-panel]");
      await expect(body.getByRole("heading", { name: "子代理", exact: true })).toBeVisible();
      await page.locator("[data-cadre-plugin-section='cadre.core:cadre.core.summary']").scrollIntoViewIfNeeded();
      await page.locator("[data-testid='summary-card']").first().screenshot({ path: `screenshots/session-core-summary-zh-${mode}.png` });
    });
  }
});

/**
 * The transcript's time line in both themes and both languages (#1062).
 *
 * The four captures exist because each covers something the others cannot: the clock and the weekday
 * come from `Intl`, the `Yesterday` word comes from the catalog, and the *date* branch is the one
 * whose convention differs most between en and zh-CN ("Sep 27" against "9月27日") — which is the
 * whole reason `Intl` is handed the locale explicitly rather than left to read the host's.
 */
for (const mode of ["light", "dark"]) {
  test(`captures session-time-separators-${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoScenario(page, "session-time-separators", { query: { mode } });
    await page.screenshot({ path: `screenshots/session-time-separators-${mode}.png` });
  });
}

test.describe("the time line in Chinese", () => {
  test.use({ locale: "zh-CN" });

  test("captures session-time-separators-zh", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoScenario(page, "session-time-separators");
    // The catalog is a dynamic import, so the page is ready before it lands. Waiting on a *word*
    // rather than on a tick is what makes this a capture of the Chinese UI: screenshotting on the
    // scenario's ready flag alone photographs English with a Chinese locale set, which is exactly
    // the kind of pass that looks fine and checks nothing.
    await expect(page.locator("[data-cadre-time-divider]", { hasText: "昨天" }).first()).toBeVisible();
    await page.screenshot({ path: "screenshots/session-time-separators-zh.png" });
  });
});

/*
  The worktrees page in Chinese (#1138).

  A separate block rather than a scenario of its own, for the reason the time-line one records: the
  catalogue is a dynamic import, so the page reports ready before the Chinese lands — screenshotting
  on the ready flag alone would photograph English with a Chinese locale set. These wait for
  `documentElement.lang` first, which is only set once the catalogue has been applied.
*/
test.describe("the worktrees page in Chinese", () => {
  test.use({ locale: "zh-CN" });

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("cadre.settings", JSON.stringify({ locale: "zh-CN" }));
      Object.defineProperty(navigator, "languages", { get: () => ["zh-CN", "zh"], configurable: true });
      Object.defineProperty(navigator, "language", { get: () => "zh-CN", configurable: true });
    });
  });

  for (const [id, wait] of [
    ["project-worktrees-list", "工作树"],
    ["project-worktree-create", "新建工作树"],
    ["project-worktree-remove-dirty", "移除工作树"],
    // #1477: the update download's progress line and its buttons, in Chinese.
    ["app-update-downloading", "手动下载安装包"],
    ["app-update-download-failed", "重试"],
  ] as const) {
    test(`captures ${id}-zh`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await gotoScenario(page, id);
      await page.waitForFunction(() => document.documentElement.lang === "zh-CN", null, { timeout: 10_000 });
      await expect(page.getByText(wait).first()).toBeVisible();
      await page.screenshot({ path: `screenshots/${id}-zh.png`, fullPage: false });
    });
  }
});

for (const mode of ["light", "dark"]) {
  test(`captures plugin-tab-waiting-${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoScenario(page, "plugin-sidebar-standalone", { query: { mode } });
    await openPluginEditor(page, "2D Asset Studio");
    await expect(page.locator('[data-cadre-plugin-pane] iframe[title="2D Asset Studio"]')).toBeVisible();
    await page.evaluate(() => window.__cadreWorkbench!.setMachineOnline(false));
    await expect(page.locator('[data-cadre-plugin-placeholder="waiting"]')).toBeVisible();
    await page.screenshot({ path: `screenshots/plugin-tab-waiting-${mode}.png` });
  });

  test(`captures plugin-tab-gone-${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoScenario(page, "buddy-plugin-pane-open", { query: { mode } });
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await page.evaluate(() => window.__cadreWorkbench!.endSession("session-editor"));
    await expect(page.locator('[data-cadre-plugin-placeholder="gone"]')).toBeVisible();
    await page.screenshot({ path: `screenshots/plugin-tab-gone-${mode}.png` });
  });
}

for (const mode of ["light", "dark"]) for (const width of [1280, 720]) {
  test(`captures plugin-polish-${mode}-${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1100 });
    await gotoScenario(page, "plugin-store-installed", { query: { mode } });
    await settlePluginIcons(page);
    await page.screenshot({ path: `screenshots/plugin-polish-${mode}-${width}.png` });
  });
}

/*
  The message action row (#1079): the reported bug was that it was only on screen under the pointer,
  so the shot that shows the fix has to be a *hover*, and the other two states a reader reaches the
  row by - keyboard focus, and neither. Both themes, because the row rests at `muted-foreground` and
  that is a colour which has a different contrast floor on each.

  `message-actions-narrow` is captured above with the others, at the scenario's own width; the
  tooltip states are taken at a narrow viewport too, because "not clipped by the gutter" is a claim
  about the case where there is a gutter to be clipped by.
*/
for (const mode of ["light", "dark"]) {
  test(`captures message-actions-tooltip-${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 800 });
    await gotoScenario(page, "message-actions-narrow", { query: { mode } });
    const copy = page.locator("[data-message-actions='user']").first().getByTestId("message-copy");
    await copy.hover();
    // The label is delayed on purpose; wait for it rather than photographing the delay.
    await expect(page.getByRole("tooltip")).toBeVisible();
    await page.screenshot({ path: `screenshots/message-actions-tooltip-${mode}.png`, fullPage: false });
  });

  test(`captures message-actions-focus-${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 800 });
    await gotoScenario(page, "message-actions-narrow", { query: { mode } });
    const copy = page.locator("[data-message-actions='user']").first().getByTestId("message-copy");
    await copy.focus();
    await expect(page.getByRole("tooltip")).toBeVisible();
    await page.screenshot({ path: `screenshots/message-actions-focus-${mode}.png`, fullPage: false });
  });
}

/*
  The row in Chinese (#1079): the tooltip is the surface whose text length changes most with the
  locale, and the backend's own long form is a full sentence -- so this is where an unclipped label
  has the least room and the wrap bound has to hold.
*/
test("captures message-actions-tooltip-zh", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("cadre.settings", JSON.stringify({ locale: "zh-CN" }));
    Object.defineProperty(navigator, "languages", { get: () => ["zh-CN", "zh"], configurable: true });
    Object.defineProperty(navigator, "language", { get: () => "zh-CN", configurable: true });
  });
  await page.setViewportSize({ width: 720, height: 800 });
  await gotoScenario(page, "message-actions-narrow");
  await page.waitForFunction(() => document.documentElement.lang === "zh-CN", null, { timeout: 10_000 });
  await page.locator("[data-message-actions='user']").first().getByTestId("message-branch").hover();
  await expect(page.getByRole("tooltip")).toBeVisible();
  await page.screenshot({ path: "screenshots/message-actions-tooltip-zh.png", fullPage: false });
});
for (const width of [390, 1280]) {
  test(`captures provider-suspended-${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "provider-suspended");
    await expect(page.getByTestId("suspended-composer")).toBeVisible();
    await page.screenshot({ path: `screenshots/provider-suspended-${width}.png`, animations: "disabled" });
    await page.getByTestId("suspended-composer").click();
    await expect(page.getByRole("dialog", { name: "Resume chat", exact: true })).toBeVisible();
    await page.screenshot({ path: `screenshots/provider-resume-${width}.png`, animations: "disabled" });
  });
}

for (const theme of ["light", "dark"]) {
  test(`captures reply-commands-${theme}`, async ({ page }) => {
    await page.setViewportSize({width:1000,height:800});
    await gotoScenario(page, "reply-commands", {query:{mode:theme}});
    await page.getByRole("button",{name:"Run",exact:true}).first().click();
    await page.getByText("Command output",{exact:true}).click();
    await page.screenshot({path:`screenshots/reply-commands-${theme}.png`,animations:"disabled"});
    await page.getByRole("button",{name:"Open terminal",exact:true}).click();
    await expect(page.locator("[data-reply-command-terminal] .xterm")).toBeVisible();
    await page.screenshot({path:`screenshots/reply-command-terminal-${theme}.png`,animations:"disabled"});
  });
}

for (const width of [390, 1280]) {
  test(`captures provider-accounts-${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1100 });
    await gotoScenario(page, "machine-provider-accounts");
    await expect(page.getByText("Work", { exact: true })).toBeVisible();
    await page.screenshot({ path: `screenshots/provider-accounts-${width}.png`, fullPage: true, animations: "disabled" });
  });
}
