/**
 * How many Chromiums the e2e suite may run at once — bounded by **cores**, with a memory term that
 * only stops a machine launching browsers that could not possibly fit.
 *
 * `playwright.config.ts` owns the policy; this file owns the arithmetic, so the numbers below can
 * be asserted against machine shapes no developer here has. Nothing else imports it.
 *
 * # The core bound
 *
 * `cores / 2`, ceilinged at eight, from a 32-core developer machine where sixteen browsers missed
 * the suite's fixed time budgets and eight did not. Below the ceiling this is Playwright's own
 * default, left alone.
 *
 * # The memory term, and the measurement that cut it down
 *
 * This briefly read `MIB_PER_WORKER = 2048`, on the theory that `rollback.spec.ts`'s timeouts on
 * the organisation's Linux runner — **six logical processors and 4,917 MiB** — were starvation, and
 * that taking it from three browsers to two would fix them. That theory was falsified by the very
 * next run, and the falsification is recorded here because the arithmetic is the obvious place to
 * reach for again.
 *
 * | run | workers | free-memory low water | result |
 * |---|---|---|---|
 * | 32167594443 | 3 | 139 MiB of 4,917 | the 3 memento-rewriting `rollback` cases failed, 6.0m |
 * | 32229004891 | 2 | **103 MiB** of 4,917 | 2 of those same 3 failed, **7.8m** |
 *
 * Halving the browsers did not raise the low-water mark, did not fix the failures, and cost 1.8
 * minutes of a job issue #230 is open about being too slow. Three things say why the memory reading
 * was the wrong signal to *steer on* — note the exact claim, which is that this dial does not fix
 * these tests, not the stronger one that memory pressure played no part at all:
 *
 * - **`freemem()` is not the headroom it looks like.** On an unconstrained Linux host Node derives
 *   it from `sysinfo`'s `freeram`, which is `MemFree` — it excludes the page cache, which is
 *   reclaimable and which a runner fills the moment it checks out a repo and installs dependencies.
 *   A few hundred MiB "free" on such a box is ordinary rather than terminal. (Some cgroup-aware
 *   libuv builds compute it differently, so treat this as the likely reading rather than a
 *   guarantee.) It is also *sampled*, so a lower figure over a longer run is not by itself a
 *   comparison between two worker counts.
 * - **No renderer was OOM-killed.** `_fixtures.ts` watches `Target.targetCrashed` precisely so a
 *   renderer that dies of memory is distinguishable from one that does not, and both runs report
 *   *no browser crash*: the tests timed out with the page alive and the app booted. That rules out
 *   the crash path; it does not rule out reclaim stalls or swap.
 * - **The failures were positional**, and this is the load-bearing one. Three workers failed three
 *   adjacent cases, two workers failed two adjacent cases, and the file-parallel run before
 *   `fullyParallel` — same runner, same 4,917 MiB, *more* workers — was green. What changed was that
 *   one file's own heavyweight cases began running at once, which is a scheduling fact. It is fixed
 *   where it happens: `e2e/rollback.spec.ts` opts that file out of `fullyParallel`.
 *
 * So {@link MIB_PER_WORKER} is 1,024 and is deliberately a **floor, not a tuner**. The number is a
 * judgement rather than a measurement — nothing here establishes 1 GiB as the least a Chromium plus
 * Monaco needs — and it is chosen to sit below 1,639 MiB, the per-browser share three concurrent
 * browsers are measured to have coped with, so that it cannot bind on any machine this suite has
 * been observed on. What it still does is keep a pathologically small container — plenty of cores, a
 * gigabyte of RAM — from launching eight browsers. If a future machine really is memory-bound, the
 * evidence should be a browser crash with an OOM exit code in `_fixtures.ts`'s report rather than a
 * `freemem()` reading; until then, `CADRE_E2E_WORKERS` is the honest override.
 *
 * **One caveat this arithmetic cannot see.** `totalmem()` reports the host's RAM, not a cgroup
 * limit, on some container/Node combinations, and it fails in the dangerous direction by
 * overestimating capacity. It is *verified* correct on the runner this was written for:
 * `_fixtures.ts` reports the same 4,917 MiB. A future runner where the two disagree needs
 * `CADRE_E2E_WORKERS`.
 */

/** The shape of the machine, in the two units that bound a browser. */
export interface MachineSize {
  /**
   * Logical processors this process may actually use — `availableParallelism()`, not
   * `cpus().length`, because a runner may be a container pinned to a few processors of a much
   * larger host and `cpus()` reports the host's.
   */
  readonly cores: number;
  /** Total physical memory, in MiB. */
  readonly totalMib: number;
}

/**
 * The absolute ceiling, from the 32-core measurement: sixteen browsers failed four cases on time
 * budgets alone, eight passed. Above this, more cores buy nothing.
 */
export const MAX_WORKERS = 8;

/**
 * Least RAM a single Chromium-plus-Monaco worker is assumed to need — an explicitly **heuristic**
 * tiny-machine guard, not a measured minimum. See the note above: it is set below the 1,639 MiB
 * apiece that three concurrent browsers are measured to have coped with, so it binds only on
 * machines far smaller than any this suite has been observed on.
 */
export const MIB_PER_WORKER = 1024;

/**
 * The worker count for a machine of this shape — at least one, whatever the numbers say, because a
 * suite that runs nothing is not a smaller suite.
 *
 * A term that cannot be read is dropped rather than allowed to poison the result: `Math.min` of a
 * `NaN` is `NaN` and the outer `Math.max` does not recover it, so an unreadable `totalMib` would
 * hand Playwright `NaN` workers instead of falling back to the bound that *is* known.
 */
export function e2eWorkerCount({ cores, totalMib }: MachineSize): number {
  const byCores = Number.isFinite(cores) ? Math.ceil(cores / 2) : MAX_WORKERS;
  const byMemory = Number.isFinite(totalMib) ? Math.floor(totalMib / MIB_PER_WORKER) : MAX_WORKERS;
  return Math.max(1, Math.min(MAX_WORKERS, byCores, byMemory));
}
