/**
 * `cadre.git-panel` rendered by a scenario, with real data (#1116, #1103).
 *
 * The plugin is the first consumer of the panel and data API, and it shipped without anyone ever
 * seeing it draw: no scenario rendered a section that reads `plugin.data.*`, so nothing caught it
 * reading an `{ok, value}` envelope the host does not send, and it drew its failure copy for reads
 * that had succeeded. These cases are the harness that would have caught it.
 *
 * The frame under test is the **real bundled package** -- the manifest the daemon loads and the
 * document `build-plugin-packages.mjs` builds -- reached through the real bridge and the real
 * `pluginDataRegistration`. Only the data behind it is the scenario's.
 */
import { mkdirSync } from "node:fs";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.beforeAll(() => {
  mkdirSync("screenshots", { recursive: true });
});

const SECTION = "[data-cadre-plugin-section='cadre.git-panel:cadre.git-panel.summary']";

/** The one frame the section holds, at the width the Summary card needs to show itself. */
async function openPanel(page: import("@playwright/test").Page, id = "plugin-git-panel") {
  await page.setViewportSize({ width: 1500, height: 1000 });
  await gotoScenario(page, id);
  const section = page.locator(SECTION);
  await expect(section).toBeVisible();
  const frame = section.locator("iframe");
  await expect(frame).toHaveCount(1);
  // The document is `allow-scripts` with no `allow-same-origin`, so `contentFrame()` goes through
  // CDP rather than the DOM -- the same access the panel fixture's spec uses.
  const panel = frame.contentFrame().locator("[data-testid='git-panel']");
  await panel.waitFor();
  return { section, frame, panel: frame.contentFrame() };
}

test.describe("the git panel plugin's section", () => {
  test("draws the host's answers rather than its failure copy", async ({ page }) => {
    const { panel } = await openPanel(page);
    // **The assertion the whole harness exists for.** Before the fix the frame read an envelope no
    // host path produces, so this line is what the owner saw instead of their repository.
    await expect(panel.getByText("Could not read this session's git information.")).toHaveCount(0);
    // And the content it should have drawn instead, from the fixture the built-in also reads.
    await expect(panel.getByText("summary-git-width")).toBeVisible();
    await expect(panel.getByText(/2 ahead, 1 behind/)).toBeVisible();
  });

  test("shows this chat's commits under their own heading, the branch's folded", async ({ page }) => {
    const { panel } = await openPanel(page);
    await expect(panel.getByText("Commits by this chat")).toBeVisible();
    /*
      **The identities, not just the count.** `toHaveCount(2)` is satisfied by the first two of the
      branch's six, which is precisely the defect the section exists to avoid -- and by two rows
      drawn from the wrong list. The fixture's session commits are the 1st and 3rd of the branch,
      with a colleague's between them, so the sha and the subject have to be the session's own.
    */
    const mine = panel.locator(".git-panel-session-commit");
    await expect(mine).toHaveCount(2);
    await expect(mine.locator(".git-panel-commit-sha")).toHaveText(["4f2a1c9", "2d0a9f7"]);
    await expect(mine.locator(".git-panel-commit-subject")).toHaveText([
      "keep the session name draft while it is being edited (#1059)",
      "feat(desktop): the Summary card, pinned beside the chat (#1063)",
    ]);
    /*
      **And the branch's history starts folded.** Rendering the first two branch commits instead of
      the session's would satisfy a count; so would a history drawn open by default, which is the
      thing the `<details>` is there to prevent. The `open` attribute is how a reader's own press
      differs from the frame's default.
    */
    const history = panel.locator(".git-panel-branch-history");
    await expect(history).toHaveCount(1);
    await expect(history.locator("summary")).toHaveText("Branch history (6 commits)");
    await expect(history).not.toHaveAttribute("open", /.*/);
    // The branch's own rows are in the DOM -- inside a closed `<details>` -- but none of them is
    // *shown*, which is the difference a count cannot make. The session's two are visible.
    await expect(panel.locator(".git-panel-commit:visible")).toHaveCount(0);
    await expect(panel.locator(".git-panel-session-commit:visible")).toHaveCount(2);
  });

  test("a PR this session opened is folded with gh's, and says so", async ({ page }) => {
    /*
      **The session-authored half of a row.** `gh` reports #1061 and the transcript recorded the
      same PR, which is the ordinary case for a session that opened its own: one row carrying
      **both** sources. A fixture that answered only `gh` would draw a plausible row with
      `data-sources="gh"` and pass every other case here, so this is the one that pins it — and the
      history reply it depends on is `answerPluginHistory`, whose absence is otherwise silent (the
      controller times out and the panel hedges instead).
    */
    const { panel } = await openPanel(page);
    const row = panel.locator(".git-panel-pr");
    await expect(row).toHaveCount(1);
    await expect(row).toHaveAttribute("data-sources", "gh+session");
    await expect(row.locator(".git-panel-pr-source")).toHaveText("Opened by this session, open now");
    // And the failure wording the missing history reply would have produced is absent.
    await expect(panel.getByText(/could not be read/)).toHaveCount(0);
  });

  test("a chat that made no commits says so in words, and never claims the search was complete", async ({ page }) => {
    const { panel } = await openPanel(page, "plugin-git-panel-no-commits");
    await expect(panel.getByText("Commits by this chat")).toBeVisible();
    // The earned claim: this fixture's daemon answers `sessionCommitsComplete: true`.
    await expect(panel.getByText("This chat has not committed on this branch.")).toBeVisible();
    await expect(panel.locator(".git-panel-session-commit")).toHaveCount(0);
  });

  test("draws the pull request with the title, the link and the branch it came from", async ({ page }) => {
    const { panel } = await openPanel(page);
    const row = panel.locator(".git-panel-pr");
    await expect(row.locator(".git-panel-pr-label")).toHaveText("AlayaGear/gear-cadre#1061");
    await expect(row.locator(".git-panel-pr-title")).toHaveText("Summary card: goals, subagents and git");
    // The URL is shown in full rather than as an anchor: the sandbox has no `allow-popups`, so a
    // link could not open. Asserted as the absence of an anchor *and* the presence of the text.
    await expect(row.locator("a")).toHaveCount(0);
    await expect(row.locator(".git-panel-pr-url")).toHaveText("https://github.com/AlayaGear/gear-cadre/pull/1061");
  });

  test("the section is a sandboxed frame, and the theme reaches it", async ({ page }) => {
    const { section, panel } = await openPanel(page);
    const frame = section.locator("iframe");
    // The sandbox the panel API is built on is unchanged by any of this.
    await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    await expect(frame).toHaveAttribute("title", "Git");
    /*
      **A themed value, read inside the frame.** The sandbox and title would both hold with theme
      propagation deleted outright, so on their own they assert nothing about the theme. The
      tokens arrive as custom properties on the frame's own root, which is what a frame does with
      them -- so the document's computed background has to be a real colour rather than the
      `transparent` fallback its stylesheet declares for a host that predates the contract.
    */
    const background = await panel.locator("body").evaluate((node) => getComputedStyle(node).backgroundColor);
    expect(background).not.toBe("rgba(0, 0, 0, 0)");
    expect(background).not.toBe("transparent");
  });
});
