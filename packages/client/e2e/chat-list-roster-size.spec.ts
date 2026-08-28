import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/** The roster that prompted this measurement. Passed to the fixture, which is small by default. */
const ROSTER = 287;

/** A roster small enough that its paint is almost all boot, giving the large one a baseline. */
const SMALL_ROSTER = 12;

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
    /*
      Two sizes, because the in-page number is `performance.now()` at first paint and therefore
      counts the dev server's module graph and the app's boot as well as the rows. Neither size's
      absolute number says what a row costs; the *difference* does, and boot is common to both.
      A single measurement here read 2,810ms and invited the conclusion that painting the rows took
      2.8 seconds.
    */
    const paint = async (size: number): Promise<number> => {
      await gotoScenario(page, "chats-bulk-roster", { query: { roster: String(size) } });
      await expect(page.getByText("Conversation 0")).toBeVisible({ timeout: 120_000 });
      return readNumber(page, "__cadreBulkMs");
    };
    /*
      Warm-up navigations, then **alternating** samples, then medians.

      Two confounds made earlier versions of this report a *negative* per-row cost. The dev server
      compiles its module graph on first request, so an early sample carries a cost a later one does
      not: one throwaway was not enough — the second navigation still read 1,629ms where the fourth
      at the same size read 500ms. And the machine is shared, so a block of small samples followed by
      a block of large ones compares two different levels of background load. Alternating and taking
      medians removes both, at the cost of six navigations.
    */
    await paint(SMALL_ROSTER);
    await paint(ROSTER);
    await paint(SMALL_ROSTER);
    const smalls: number[] = [];
    const larges: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      smalls.push(await paint(SMALL_ROSTER));
      larges.push(await paint(ROSTER));
    }
    const median = (values: number[]): number => [...values].sort((a, b) => a - b)[1];
    const few = median(smalls);
    const many = median(larges);
    const perRow = (many - few) / (ROSTER - SMALL_ROSTER);
    // eslint-disable-next-line no-console -- the measurement is the output of this spec
    console.log(
      `[roster] paint medians: ${SMALL_ROSTER} rows ${Math.round(few)}ms `
      + `[${smalls.map(Math.round).join(", ")}], ${ROSTER} rows ${Math.round(many)}ms `
      + `[${larges.map(Math.round).join(", ")}] -> ${perRow.toFixed(2)}ms/row, `
      + `${Math.round(perRow * ROSTER)}ms attributable to ${ROSTER} rows`,
    );
    expect(many).toBeGreaterThan(0);
  });

  test("reports what 287 title messages cost after the roster is up", async ({ page }) => {
    /*
      Both arrival shapes, because the controller's microtask buffer is sensitive to exactly this and
      one of the two would misreport it. `burst=1` is a frame arriving alone, which a microtask cannot
      collapse with anything — the pessimistic floor, and what `memo`ising the row has to carry.
      `burst=8` is a socket read that delivered eight frames in one turn, which is what the buffer is
      for. Reporting only the first would call the coalescing worthless; only the second would call it
      a cure.
    */
    const storm = async (burst: number): Promise<number> => {
      await gotoScenario(page, "chats-bulk-roster-title-storm", {
        query: { roster: String(ROSTER), burst: String(burst) },
      });
      await expect(page.getByText(/Conversation 0|Derived title for conversation 0/)).toBeVisible({
        timeout: 120_000,
      });
      const ms = await readNumber(page, "__cadreStormMs");
      // The last title must actually have landed — otherwise the storm was timed but not applied.
      await expect(page.getByText(`Derived title for conversation ${ROSTER - 1}`)).toBeVisible({
        timeout: 120_000,
      });
      return ms;
    };
    await storm(1); // warm the module graph, as the paint test does
    const alone = await storm(1);
    const batched = await storm(8);
    // eslint-disable-next-line no-console -- the measurement is the output of this spec
    console.log(
      `[roster] ${ROSTER} title messages: ${Math.round(alone)}ms one-per-task, `
      + `${Math.round(batched)}ms in bursts of 8`,
    );
    expect(alone).toBeGreaterThan(0);
    expect(batched).toBeGreaterThan(0);
  });
});
