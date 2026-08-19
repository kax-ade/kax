import { describe, expect, it } from "vitest";

import { MAX_WORKERS, e2eWorkerCount } from "./e2e-workers";

/**
 * The three machine shapes this rule actually meets, named rather than parameterised: the number
 * that matters is different on each, and a table would hide which one the change was for.
 */
describe("e2eWorkerCount", () => {
  /**
   * **Deliberately reversed.** This asserted `2` for one commit, on the theory that the runner's
   * `rollback.spec.ts` timeouts were memory starvation. Run 32229004891 then ran the suite at two
   * workers and reported a *lower* free-memory low water (103 MiB against 139), the same failures,
   * and 1.8 minutes more wall clock. The memory term is a floor now, so this shape is back to what
   * its cores allow — and the timeouts are fixed in `e2e/rollback.spec.ts`, where they were caused.
   */
  it("gives the organisation's runner the three browsers its cores allow", () => {
    // Six logical processors and 4,917 MiB, as `_fixtures.ts` reports them: 1,639 MiB apiece, which
    // is the largest per-browser share three concurrent browsers are known to have coped with.
    expect(e2eWorkerCount({ cores: 6, totalMib: 4917 })).toBe(3);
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
   * **The everyday machines the memory term must now leave alone.** At 2,048 MiB apiece it quietly
   * took a worker off ordinary developer hardware — a "16 GB" laptop went from eight to seven — to
   * fix a runner it turned out not to fix. Pinned so that cost cannot come back unnoticed.
   */
  it("leaves ordinary developer machines on their cores alone", () => {
    expect(e2eWorkerCount({ cores: 16, totalMib: 15_974 })).toBe(8); // a "16 GB" laptop: was 7
    expect(e2eWorkerCount({ cores: 16, totalMib: 16_384 })).toBe(8);
    expect(e2eWorkerCount({ cores: 8, totalMib: 8192 })).toBe(4);
    expect(e2eWorkerCount({ cores: 8, totalMib: 7938 })).toBe(4); // was 3
  });

  /**
   * And the shape it still exists for: cores in abundance, RAM that could not hold one browser per
   * two of them. This is the only thing the memory term is now claiming to know.
   */
  it("still refuses to fill a tiny container's cores with browsers", () => {
    expect(e2eWorkerCount({ cores: 16, totalMib: 2048 })).toBe(2);
    expect(e2eWorkerCount({ cores: 8, totalMib: 1024 })).toBe(1);
  });

  it("drops a term it cannot read rather than returning NaN", () => {
    // `Math.min(8, 3, NaN)` is `NaN` and `Math.max(1, NaN)` does not recover it, so an unreadable
    // figure would reach Playwright as `NaN` workers. Fall back to the bound that is known.
    expect(e2eWorkerCount({ cores: 6, totalMib: Number.NaN })).toBe(3);
    expect(e2eWorkerCount({ cores: Number.NaN, totalMib: 4917 })).toBe(4);
  });
});
