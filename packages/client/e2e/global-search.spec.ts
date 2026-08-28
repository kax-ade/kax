/**
 * Global search, in a real workbench.
 *
 * What is left for a browser to prove, after `src/search/*.test.ts` and
 * `src/components/GlobalSearch/*.test.tsx` have covered the grammar, the fan-out and the panel:
 *
 * 1. **The panel is a page in the editor area, and the chat list beside it is untouched.** That is a
 *    claim about two real columns with a real viewport, and it is the one thing the jsdom tests
 *    structurally cannot see: a panel that covered the window, or squeezed the conversations into a
 *    sliver, would render perfectly in a test with no layout.
 * 2. **Nothing is folded**: the syntax card is readable on arrival, which is the state a first-time
 *    user is in and the one the 288px column could not afford to show.
 * 3. **A partial answer says which machine went dark**, end to end, through the real store.
 *
 * Three cases, in one small file, because CI shards by file.
 *
 * `serial` for **load**, not for shared state - each Playwright test gets its own context, so the
 * persisted recent-searches list is not shared between them. Every case here boots buddy mode with
 * three machines and runs a fan-out, which makes them among the heaviest in the suite, and three of
 * them starting at once under `fullyParallel` was measured to tip the whole run: two restore cases
 * elsewhere timed out, a *different* two on the next run, and the suite went green again at six
 * workers instead of eight with nothing else changed. `src/test-support/e2e-workers.ts` records the
 * same positional failure mode and the same fix from `rollback.spec.ts`. One worker, in sequence,
 * costs seconds here and takes the peak back out.
 */
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

test.describe.serial("global search", () => {
  test("opens as a page in the editor area, leaving the chat list its column", async ({ page }) => {
    await gotoScenario(page, "buddy-search-empty");

    const panel = page.locator("[data-cadre-search-panel]");
    await expect(panel).toHaveCount(1);
    // Inside the page frame, which is what says it is in the editor area rather than the sidebar.
    const host = page.locator("[data-cadre-workspace-page]");
    await expect(host).toHaveAttribute("data-cadre-workspace-page", "search");

    /*
     * Beside the chat list, not over it - and the chat list still has a column worth reading.
     *
     * Measured against real boxes rather than asserted with `toBeVisible`, which is the only
     * reading that can fail. `toBeVisible` is a claim about layout and styles - non-empty box, no
     * `display: none`, no `visibility: hidden` - and a chat list pushed a thousand pixels below the
     * fold, or crushed to two pixels by a panel above it, satisfies every one of them.
     *
     * The reading is "nothing is clipped": the list's whole box is inside the viewport, so its
     * on-screen height is its real height. That is exactly what the first attempt at this feature
     * could not say - sharing the 288px column with an unfolded syntax card left the list a measured
     * 96px of a taller box, about two rows, with the rest below the fold.
     */
    const chatList = page.getByLabel("chats", { exact: true });
    const [panelBox, listBox] = await Promise.all([panel.boundingBox(), chatList.boundingBox()]);
    expect(panelBox).not.toBeNull();
    expect(listBox).not.toBeNull();
    expect(panelBox!.x).toBeGreaterThanOrEqual(listBox!.x + listBox!.width - 1);
    const viewport = page.viewportSize()!;
    // Both edges. Subtracting an unclamped `y` was self-cancelling: a list pushed *above* the
    // viewport measured its full height as on-screen and passed, which is the same clipping the
    // case exists to catch, only in the other direction.
    expect(listBox!.y).toBeGreaterThanOrEqual(0);
    expect(listBox!.y).toBeLessThan(viewport.height);
    const top = Math.max(listBox!.y, 0);
    const onScreen = Math.min(listBox!.y + listBox!.height, viewport.height) - top;
    expect(onScreen).toBeCloseTo(listBox!.height, 0);

    // The conversation is still mounted under the page, so pressing a chat costs nothing to return.
    await expect(page.locator("[data-cadre-session-pane]")).toHaveCount(1);
    // Focused, which is what the row and `Ctrl+Shift+F` both ask for: the caret is the point of
    // opening search, and a page whose box has to be clicked before typing wasted the trip.
    await expect(page.locator("[data-cadre-search-input]")).toBeFocused();
    /*
     * And the syntax card is simply there. It was folded in the sidebar and unfolded on focus, so
     * this used to be a case about a reveal; on a page it is a case about there being nothing to
     * reveal. A fold reintroduced here would be invisible to every jsdom test that focuses the box
     * first, which is nearly all of them.
     */
    await expect(page.locator("[data-cadre-search-empty]")).toBeVisible();
  });

  test("answers across machines, naming the machine each conversation is on", async ({ page }) => {
    await gotoScenario(page, "buddy-search-results");

    const hits = page.locator("[data-cadre-search-hit]");
    await expect(hits.first()).toBeVisible();
    // Every hit carries a highlighted span. A row without one is a result the daemon matched and
    // the client cannot show the user *why*, which reads as a false positive.
    const marks = await hits.evaluateAll((rows) =>
      rows.map(
        (row) => row.querySelector("mark")?.textContent?.toLowerCase() ?? null,
      ),
    );
    expect(marks.length).toBeGreaterThan(0);
    expect(marks.every((mark) => mark === "deploy")).toBe(true);

    // `from:me`, so the agent's own messages about deploying must be absent - the filter is the
    // feature, and a panel that quietly ignored a token would still look full of plausible hits.
    const groups = page.locator("[data-cadre-search-group]");
    const text = (await groups.allTextContents()).join("\n");
    expect(text).toContain("Studio Workstation");
    expect(text).toContain("Travel Laptop");
    expect(text).not.toContain("changed path");
    // The asleep machine is not a hit and not a gap.
    expect(text).not.toContain("Offline Lab Box");
  });

  test("names the machine that did not answer", async ({ page }) => {
    await gotoScenario(page, "buddy-search-partial");

    const banner = page.locator("[data-cadre-search-coverage]");
    await expect(banner).toBeVisible();
    // Named rather than counted: "1 of 2 answered" alone leaves the user to guess which half of
    // their history this list is missing.
    await expect(banner).toContainText("Travel Laptop");
    // And the hits that *did* arrive are still on screen - a partial answer is not an error state.
    await expect(page.locator("[data-cadre-search-hit]").first()).toBeVisible();
    // The chat list is untouched no matter how many hits came back - it is in the other column now,
    // which is what retired the 42vh cap the results used to scroll inside.
    await expect(page.getByLabel("chats", { exact: true })).toBeVisible();
  });
});
