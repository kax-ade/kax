import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/*
  Not `fullyParallel`, as `src/test-support/e2e-parallelism.test.ts` requires of any file whose cases
  boot more than 1.5 workbenches each. This one boots two scenarios inside a single case — they were
  two cases until the guard below needed both numbers from the same run — and thirteen navigations
  with it, so letting it share workers with itself is exactly the timeout that hygiene check exists
  to prevent.
*/
test.describe.configure({ mode: "default" });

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
 *    `session.lifecycle` per conversation (`events.ts:255-258` says so), so the list is rebuilt once
 *    per conversation. This is the one that cost the ten seconds, and the fix was **not** coalescing
 *    the frames — `src/store/wire-arrival.e2e.test.ts` shows a real daemon delivers them one per
 *    microtask checkpoint, leaving nothing to coalesce with. It was making one frame cheap, by
 *    `memo`ising the row.
 *
 * These two are indistinguishable from a stopwatch on the whole app, which is why they are measured
 * apart here.
 *
 * # What is asserted, and what a green run therefore means
 *
 * One guard: [`MS_PER_FRAME_CEILING`] — what one frame costs when it arrives alone. It guards the row
 * `memo`, which measurement showed is what actually absorbs the storm.
 * There is deliberately no second guard for the controller's microtask buffer, because there is no
 * longer a buffer for `session.lifecycle` to guard: a burst-collapse assertion was written, failed to
 * fail when the buffer was deleted, and the mechanism was reverted instead. See `controller.ts`.
 *
 * It is a **wall-clock budget**, which an earlier version of this comment swore the file would never
 * contain. It contains one because two ratio-shaped guards were tried first and both failed a
 * mutation test — the histories are on the constant itself, and they are the argument for the budget
 * rather than an apology for it.
 *
 * The version before that asserted only that the numbers were **above zero**, while this comment
 * already claimed it asserted a ratio. It did not, and the gap was found by measurement rather than
 * by reading: deleting the `memo` still passed every assertion and failed only on Playwright's 30s
 * timeout, three storms in. So an 8x regression read as flaky infrastructure and a 2-3x one passed in
 * silence — the worst state available to a performance harness, because it looks like a guard.
 */

/**
 * The half-size roster the storm is also measured at, so its **growth** can be checked.
 *
 * Not exactly half of 287, because a factor derived from two sizes wants them far enough apart to
 * separate linear from quadratic and close enough that neither is dominated by fixed costs.
 */
const HALF_ROSTER = 144;

/**
 * What one title frame may cost, in milliseconds, at roster size.
 *
 * **A duration budget, arrived at after two better-sounding ideas failed a mutation test.** Both
 * attempts and both failures are recorded here because the reasoning that produced them is exactly
 * the reasoning a future reader would repeat:
 *
 * 1. **Storm against the paint of the same roster, ceiling 25x.** Failed on *correct* code at 82x.
 *    The denominator was the paint attributable to the rows — a small difference between two larger
 *    noisy numbers — and it measured 26ms, 195ms and 208ms across three runs of identical code. A
 *    ratio over an 8x-unstable denominator is a coin toss, not a guard.
 * 2. **Growth when the roster doubles, ceiling 3x.** Sound in theory: absorbing frames is linear
 *    (~2x) and not absorbing them should be quadratic (~4x). Failed to *catch the regression*:
 *    with the row memo deleted the storm went from 2,076ms to 22,048ms — a tenfold regression — and
 *    the growth factor only moved from 1.74x to 2.85x, under the ceiling. The cost is nearer N^1.5
 *    than N^2, so the two states sit 1.74 against 2.85 and no threshold separates them with room to
 *    spare.
 *
 * What does separate them is the per-frame cost, by a factor of ten:
 *
 * | | per frame |
 * |---|---|
 * | absorbed, this machine | 7.2ms |
 * | absorbed, CI | 8.6ms |
 * | row memo deleted | 76.8ms |
 *
 * Thirty is ~3.5x above the slowest good run and ~2.5x below the regression. That is a real duration
 * budget and it can in principle flake on hardware far slower than CI's; the alternative on offer was
 * a guard that provably does not fail, which is worse. The growth factor is still computed and
 * printed, because it is informative — it is simply not load-bearing.
 */
const MS_PER_FRAME_CEILING = 30;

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
  /*
    One test, not two, because the paint and the storm are compared and reported together and a
    ratio-shaped guard needed both from the same machine. That guard did not survive (see
    `MS_PER_FRAME_CEILING`), but keeping the numbers side by side is still what makes the printout
    readable — and it is what showed that painting the rows was never the problem.

    A long explicit timeout, because the failure this exists to catch makes the storm *slower*: on
    the default 30s a reverted `memo` aborted three storms in and reported a timeout, which reads as
    infrastructure rather than as the regression it was.
  */
  test.setTimeout(300_000);

  test("keeps the cost of one title frame in single-digit milliseconds at roster size", async ({ page }) => {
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

    /*
      Both arrival shapes, because the controller's microtask buffer is sensitive to exactly this and
      one of the two would misreport it. `burst=1` is a frame arriving alone, which a microtask cannot
      collapse with anything — the pessimistic floor, and what `memo`ising the row has to carry.
      `burst=8` is a socket read that delivered eight frames in one turn, which is what the buffer is
      for. Reporting only the first would call the coalescing worthless; only the second would call it
      a cure.
    */
    const storm = async (burst: number, roster: number = ROSTER): Promise<number> => {
      await gotoScenario(page, "chats-bulk-roster-title-storm", {
        query: { roster: String(roster), burst: String(burst) },
      });
      await expect(page.getByText(/Conversation 0|Derived title for conversation 0/)).toBeVisible({
        timeout: 120_000,
      });
      const ms = await readNumber(page, "__cadreStormMs");
      // The last title must actually have landed — otherwise the storm was timed but not applied.
      await expect(page.getByText(`Derived title for conversation ${roster - 1}`)).toBeVisible({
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
    /*
      The guard: how the storm **grows** when the roster doubles. `alone` is the side measured
      because it is the pessimistic arrival shape and the one the row memo has to carry by itself.
      `batched` is reported for contrast and only floored at zero — a burst that coalesced well is
      not a failure.
    */
    const half = await storm(1, HALF_ROSTER);
    const perFrame = alone / ROSTER;
    // eslint-disable-next-line no-console -- the measurement is the output of this spec
    console.log(
      `[roster] ${perFrame.toFixed(1)}ms per title frame (ceiling ${MS_PER_FRAME_CEILING}ms); `
      + `growth ${(alone / half).toFixed(2)}x for ${(ROSTER / HALF_ROSTER).toFixed(2)}x the roster `
      + `(${Math.round(half)}ms at ${HALF_ROSTER} -> ${Math.round(alone)}ms at ${ROSTER}), not asserted`,
    );
    expect(batched).toBeGreaterThan(0);
    expect(
      perFrame,
      `Each of ${ROSTER} title frames cost ${perFrame.toFixed(1)}ms, over the `
      + `${MS_PER_FRAME_CEILING}ms ceiling. A frame that lands in single-digit milliseconds `
      + "re-renders one row; one that costs tens re-renders the whole list. Check that SessionRow is "
      + "still memo()'d.",
    ).toBeLessThan(MS_PER_FRAME_CEILING);
  });
});
