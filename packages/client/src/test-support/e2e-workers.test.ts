import { describe, expect, it } from "vitest";

import { MAX_WORKERS, e2eWorkerCount } from "./e2e-workers";

/**
 * The three machine shapes this rule actually meets, named rather than parameterised: the number
 * that matters is different on each, and a table would hide which one the change was for.
 */
describe("e2eWorkerCount", () => {
  it("gives the organisation's runner two browsers, not the three that starved it", () => {
    // Six logical processors and 4,917 MiB, as `_fixtures.ts` reported them on run 32167594443.
    // The core rule alone says three, and three is what drove free memory to 139 MiB and timed out
    // every case in `rollback.spec.ts` that boots a workbench.
    expect(e2eWorkerCount({ cores: 6, totalMib: 4917 })).toBe(2);
  });

  it("leaves a developer machine at the ceiling, where memory is not the scarce resource", () => {
    // 64 GiB allows 32 by memory and 16 by cores; the ceiling is what binds, exactly as before.
    expect(e2eWorkerCount({ cores: 32, totalMib: 65_536 })).toBe(MAX_WORKERS);
  });

  it("leaves a GitHub-hosted runner at one, where cores are the scarce resource", () => {
    // 2 cores and 7,938 MiB: one by cores, three by memory. Unchanged, and it passed there.
    expect(e2eWorkerCount({ cores: 2, totalMib: 7938 })).toBe(1);
  });

  it("never returns zero, however little there is to go round", () => {
    // A machine below one worker's share still has to run the suite; it just runs it serially.
    expect(e2eWorkerCount({ cores: 1, totalMib: 512 })).toBe(1);
  });

  /**
   * The memory term binds on ordinary machines too, not only on the runner that went red, and that
   * is a deliberate policy rather than a side effect nobody priced. Pinned so the next person to
   * move `MIB_PER_WORKER` sees which everyday shapes move with it.
   */
  it("costs a core-rich machine a worker once RAM is under 2 GiB apiece", () => {
    // A "16 GB" machine reports ~15.6 GiB usable, which is under 2 GiB for the eighth worker.
    expect(e2eWorkerCount({ cores: 16, totalMib: 15_974 })).toBe(7); // was 8 on cores alone
    expect(e2eWorkerCount({ cores: 16, totalMib: 16_384 })).toBe(8); // a full 16 GiB: unchanged
    expect(e2eWorkerCount({ cores: 8, totalMib: 8192 })).toBe(4); // exactly 2 GiB each: unchanged
    expect(e2eWorkerCount({ cores: 8, totalMib: 7938 })).toBe(3); // just under: one fewer
  });

  it("drops a term it cannot read rather than returning NaN", () => {
    // `Math.min(8, 3, NaN)` is `NaN` and `Math.max(1, NaN)` does not recover it, so an unreadable
    // figure would reach Playwright as `NaN` workers. Fall back to the bound that is known.
    expect(e2eWorkerCount({ cores: 6, totalMib: Number.NaN })).toBe(3);
    expect(e2eWorkerCount({ cores: Number.NaN, totalMib: 4917 })).toBe(2);
  });
});
