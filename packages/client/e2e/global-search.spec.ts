/**
 * Global search, in a real workbench.
 *
 * What is left for a browser to prove, after `src/search/*.test.ts` and
 * `src/components/GlobalSearch/*.test.tsx` have covered the grammar, the fan-out and the panel:
 *
 * 1. **The panel is in the sidebar above the workspace title, and the chat list survives it.**
 *    That is a claim about a real flex column with a real editor area beside it, and it is the one
 *    thing the jsdom tests structurally cannot see: a panel that grew without bound would still
 *    render perfectly in a test with no viewport.
 * 2. **Idle it costs the column a box and nothing else**, and focusing it is what unfolds the rest.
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
  test("sits above the workspace title without displacing the chat list", async ({ page }) => {
    await gotoScenario(page, "buddy-search-empty");

    const panel = page.locator("[data-cadre-search-panel]");
    await expect(panel).toHaveCount(1);
    // Above the workspace title, which is the thing the user asked for and the only part of this
    // that a class name cannot assert: both boxes are measured and compared.
    const project = page.getByLabel("active workspace");
    const [panelBox, projectBox] = await Promise.all([
      panel.boundingBox(),
      project.boundingBox(),
    ]);
    expect(panelBox).not.toBeNull();
    expect(projectBox).not.toBeNull();
    expect(panelBox!.y + panelBox!.height).toBeLessThanOrEqual(
      projectBox!.y + 1,
    );
    /*
     * And the chat list is still on screen under it. This is the whole cost of the move: a 288px
     * column now carries both, and a panel that took the column would have made search a mode.
     *
     * Measured against the viewport rather than asserted with `toBeVisible`, which is the only
     * reading that can fail. `toBeVisible` is a claim about layout and styles - non-empty box, no
     * `display: none`, no `visibility: hidden` - and a chat list pushed a thousand pixels below the
     * fold satisfies every one of them. The regression this guards against is exactly that push, so
     * the assertion has to be about where the box *is*.
     */
    const chatList = page.getByLabel("chats", { exact: true });
    await expect(chatList).toBeVisible();
    const chatListBox = (await chatList.boundingBox())!;
    const viewport = page.viewportSize()!;
    expect(chatListBox.y).toBeLessThan(viewport.height);
    /*
     * And not a sliver, either: a list with two pixels on screen is a list nobody can use.
     *
     * The floor is 80px against a **measured 96px**, which is this layout's worst case rather than
     * its resting one - the scenario boots with the box focused, so the syntax card is unfolded and
     * taking 399 of the column's 800. Folded, the same list gets ~350px. Two facts are worth having
     * written down here, because both are easy to misread later: the tightest the chat list ever
     * gets is about two rows, and it gets there only while the panel is open over it.
     */
    const onScreen = Math.min(chatListBox.y + chatListBox.height, viewport.height) - chatListBox.y;
    expect(onScreen).toBeGreaterThan(80);
    // The editor area is untouched - search is no longer an editor at all.
    await expect(page.locator("[data-cadre-session-pane]")).toHaveCount(1);
    // Focused, which is what the scenario did, and what unfolds the syntax card below the box.
    await expect(page.locator("[data-cadre-search-input]")).toBeFocused();
    const revealed = page.locator("[data-cadre-search-empty]");
    await expect(revealed).toBeVisible();

    /*
     * And the reveal folds away on the *completed* click, never on the mousedown that begins one.
     *
     * This is the case that only a real browser can fail. Blur fires on mousedown, so a panel that
     * collapsed there would shorten this column while the control being pressed further down it is
     * still under the pointer: the mouseup would land on whatever slid up into that spot, no click
     * would be dispatched, and every button in the sidebar below the box would be dead whenever the
     * box happened to hold the caret. Pressed and released in two steps, because the moment in
     * between them is the whole assertion.
     *
     * Pressed on a **real chat row**, and the row's own click is counted. Holding the panel open
     * across the mousedown is necessary but not sufficient: the panel could still fold on `mouseup`
     * before the browser synthesised the click, and a test that only watched the panel would call
     * that a pass while the row underneath stayed dead. The counter is what closes that gap - it
     * goes up only if the row genuinely received the click the user aimed at it.
     */
    const row = page.getByRole("button", { name: /^open session /i }).first();
    await expect(row).toBeVisible();
    await row.evaluate((node) => {
      (window as unknown as { __rowClicks: number }).__rowClicks = 0;
      node.addEventListener("click", () => {
        (window as unknown as { __rowClicks: number }).__rowClicks += 1;
      });
    });

    const rowBox = (await row.boundingBox())!;
    await page.mouse.move(rowBox.x + rowBox.width / 2, rowBox.y + rowBox.height / 2);
    await page.mouse.down();
    await expect(revealed).toBeVisible();
    await page.mouse.up();
    await expect(revealed).toBeHidden();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __rowClicks: number }).__rowClicks))
      .toBe(1);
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
    // The chat list keeps its floor no matter how many hits came back. That is what the cap on the
    // scrolling results box buys, and it is the one promise the sidebar makes that only a real
    // viewport can check.
    await expect(page.getByLabel("chats", { exact: true })).toBeVisible();
  });
});
