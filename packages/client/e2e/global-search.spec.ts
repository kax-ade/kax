/**
 * Global search, in a real workbench.
 *
 * What is left for a browser to prove, after `src/search/*.test.ts` and
 * `src/components/GlobalSearch/*.test.tsx` have covered the grammar, the fan-out and the panel:
 *
 * 1. **The panel is a dialog over the conversation** (owner, 2026-10-28), which stays mounted under
 *    it, with the caret in the box on arrival.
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
  test("opens as a dialog over the conversation, with the caret in its box", async ({ page }) => {
    await gotoScenario(page, "buddy-search-empty");

    const panel = page.locator("[data-cadre-search-panel]");
    await expect(panel).toHaveCount(1);
    // A dialog (owner, 2026-10-28), not a page in the editor column.
    const dialog = page.getByRole("dialog", { name: "Search all chats" });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("[data-cadre-search-panel]")).toHaveCount(1);
    await expect(page.locator("[data-cadre-workspace-page]")).toHaveCount(0);

    // The conversation is still mounted under it, so closing it costs nothing to return.
    await expect(page.locator("[data-cadre-session-pane]")).toHaveCount(1);
    // Focused, which is what the icon and `Ctrl+Shift+F` both ask for: the caret is the point of
    // opening search, and a dialog whose box has to be clicked before typing wasted the trip.
    await expect(page.locator("[data-cadre-search-input]")).toBeFocused();
    // And the syntax card is simply there, with nothing to unfold.
    await expect(page.locator("[data-cadre-search-empty]")).toBeVisible();

    // Escape closes it, back to the conversation.
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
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
  });
});
