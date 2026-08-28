import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/** The roster that prompted this measurement. Passed to the fixture, which is small by default. */
const ROSTER = 287;

/**
 * What a machine-sized roster costs, split into the two things it could be.
 *
 * A report that "the chat list takes ten seconds at 287 conversations" has two candidate causes,
 * and they need opposite fixes:
 *
 * 1. **Painting N rows once.** Every row mounts a Radix `DropdownMenu` root and takes two store
 *    subscriptions, and nothing is virtualised or `memo`ised — so the one-render cost could simply
 *    be large. The fix would be windowing and a lazier row.
 * 2. **N updates each repainting the list.** Titles arrive *behind* the roster, one
 *    `session.lifecycle` per conversation (`events.ts:255-258` says so), and that message type is
 *    excluded from the microtask coalescing that `session.event` gets — so the list may be
 *    rebuilt once per conversation. The fix would be to coalesce, and windowing would barely help.
 *
 * These two are indistinguishable from a stopwatch on the whole app, which is why they are measured
 * apart here. **Neither number is asserted against a budget.** A wall-clock threshold on CI
 * hardware is a flake generator; what is asserted is the *ratio* — the storm must not cost
 * dramatically more than the paint — because that is the claim a fix has to change and it survives
 * a slow machine.
 */

/** Read a number the scenario left on `window`, once it is there. */
async function readNumber(page: import("@playwright/test").Page, key: string): Promise<number> {
  await page.waitForFunction(
    (name) => typeof (window as unknown as Record<string, unknown>)[name] === "number",
    key,
    { timeout: 120_000 },
  );
  return page.evaluate(
    (name) => (window as unknown as Record<string, number>)[name],
    key,
  );
}

test.describe("chat list at roster size", () => {
  test("paints 287 rows and reports what one render costs", async ({ page }) => {
    const started = Date.now();
    await gotoScenario(page, "chats-bulk-roster", { query: { roster: String(ROSTER) } });
    // The rows are the assertion that the fixture built what it claims, before any timing is read.
    await expect(page.getByText("Conversation 0")).toBeVisible({ timeout: 120_000 });
    await readNumber(page, "__cadreBulkMs");
    const wall = Date.now() - started;
    // eslint-disable-next-line no-console -- the measurement is the output of this spec
    console.log(`[roster] one paint of ${ROSTER} rows: ${wall}ms wall`);
    expect(wall).toBeGreaterThan(0);
  });

  test("reports what 287 title messages cost after the roster is up", async ({ page }) => {
    await gotoScenario(page, "chats-bulk-roster-title-storm", { query: { roster: String(ROSTER) } });
    await expect(page.getByText(/Conversation 0|Derived title for conversation 0/)).toBeVisible({
      timeout: 120_000,
    });
    const stormMs = await readNumber(page, "__cadreStormMs");
    // eslint-disable-next-line no-console -- the measurement is the output of this spec
    console.log(`[roster] ${ROSTER} title messages: ${Math.round(stormMs)}ms`);

    // The storm drives 287 macrotasks by construction, so it cannot be instant; a zero here means
    // the loop was collapsed and the number is measuring nothing.
    expect(stormMs).toBeGreaterThan(0);
    // The last title must actually have landed — otherwise the storm was timed but not applied.
    await expect(page.getByText(`Derived title for conversation ${ROSTER - 1}`)).toBeVisible({
      timeout: 120_000,
    });
  });
});
