/**
 * Global search, in a real workbench.
 *
 * What is left for a browser to prove, after `src/search/*.test.ts` and
 * `src/components/GlobalSearch/*.test.tsx` have covered the grammar, the fan-out and the panel:
 *
 * 1. **Search lands in the reference column, replacing the previewer's placeholder.** That is a
 *    claim about `planBuddyLayout` and the real editor part, and it is the one thing the jsdom
 *    tests structurally cannot see. Search deliberately carries no layout exception - it is a
 *    non-session editor and `roleOf` files it under `reference` on that basis alone - so the way
 *    to know the reasoning held is to open it and count the groups.
 * 2. **The route a person takes exists.** The empty split column has to advertise the feature, or
 *    a keybinding is the only door and nobody finds it.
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
  test("opens into the reference column in place of the previewer", async ({ page }) => {
    await gotoScenario(page, "buddy-search-empty");

    const panel = page.locator("[data-cadre-search-panel]");
    await expect(panel).toHaveCount(1);
    // In the *second* group: the first is the chat's, and a search that opened beside the
    // transcript rather than across from it would be a broken buddy layout, not a styling nit.
    const groups = page.locator(".editor-group-container");
    await expect(groups).toHaveCount(2);
    await expect(groups.nth(1).locator("[data-cadre-search-panel]")).toHaveCount(1);
    // Replaced, not stacked: the placeholder previewer is retired once a real reference is open.
    await expect(page.locator("[data-cadre-preview-pane]")).toHaveCount(0);
    // The chat is untouched. Invariant I1 is one session editor, and search must not cost it.
    await expect(page.locator("[data-cadre-session-pane]")).toHaveCount(1);
    // Focused on arrival, so the pane is usable without a second click.
    await expect(page.locator("[data-cadre-search-input]")).toBeFocused();
  });

  test("answers across machines, naming the machine each conversation is on", async ({ page }) => {
    await gotoScenario(page, "buddy-search-results");

    const hits = page.locator("[data-cadre-search-hit]");
    await expect(hits.first()).toBeVisible();
    // Every hit carries a highlighted span. A row without one is a result the daemon matched and
    // the client cannot show the user *why*, which reads as a false positive.
    const marks = await hits.evaluateAll((rows) =>
      rows.map((row) => row.querySelector("mark")?.textContent?.toLowerCase() ?? null),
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
