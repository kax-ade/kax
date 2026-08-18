/**
 * How many Chromiums the e2e suite may run at once — bounded by **cores and by memory**, because
 * one of those is what actually ran out.
 *
 * `playwright.config.ts` owns the policy; this file owns the arithmetic, so the numbers below can
 * be asserted against machine shapes no developer here has. Nothing else imports it.
 *
 * # The memory bound, and the run that bought it
 *
 * The core bound (`cores / 2`, ceilinged at eight) came from a 32-core developer machine, where
 * sixteen browsers missed the suite's fixed time budgets and eight did not. It says nothing about
 * RAM, and the organisation's Linux runner is the shape that makes the omission matter: **six
 * logical processors and 4,917 MiB**, i.e. 0.8 GiB per core, where the rule asked for three
 * browsers.
 *
 * That was survivable while Playwright's default gave each *file* to one worker: three concurrently
 * running files are three unrelated weights, and the suite was green at 5.9 minutes with a
 * low-water mark of 1,566 MiB free. Turning on `fullyParallel` let three cases from the *same* file
 * run at once, and `rollback.spec.ts` is five cases that each boot a whole workbench. On run
 * 32167594443 all three of its heavy cases started within 2.4 seconds of each other, free memory
 * fell to **139 MiB of 4,917**, and the machine stopped keeping up: `page.goto` of a static
 * `favicon.png` on loopback took 7.2s, and a scenario that is ready in about a second took 14.9s.
 * All three then blew the 30s test budget while the page snapshot showed a healthy, fully booted
 * app in exactly the state asserted. Nothing was broken; nothing was fast enough.
 *
 * So a browser is a memory unit as much as a CPU unit, and the quantity to bound is the same one
 * the core rule bounds — the absolute number of browsers — against the other resource.
 *
 * # Why 2 GiB apiece
 *
 * Measured from the failure rather than guessed: three of them plus vite, the test runner and the
 * OS did not fit in 4,917 MiB, so a browser's share is more than 1,639 MiB. {@link MIB_PER_WORKER}
 * rounds that to the next power of two, which gives the starved runner two workers instead of
 * three and leaves the margin the observed low-water mark did not have.
 *
 * **Where the new term binds, stated exactly rather than reassuringly.** It wins whenever a machine
 * has less than 2 GiB for every worker its cores would allow, which is not only the pathological
 * runner: a 16-core machine sold as 16 GB reports ~15.6 GiB and goes from eight workers to seven,
 * and an 8-core/7.9 GiB one from four to three. That is the rule working rather than a regression
 * — those are the same shape as
 * the runner that died, scaled up — but it is a real reduction on machines that were not failing,
 * so the boundary is pinned in the tests rather than left to be discovered. A 32-core/64 GiB
 * developer machine allows 32 by memory and is still held at the ceiling of eight; a 2-core/7.9 GiB
 * GitHub-hosted runner allows three and is still held at one by its cores.
 *
 * **Two caveats this arithmetic cannot see**, both worth knowing before trusting it further:
 *
 * - `totalmem()` reports the host's RAM, not a cgroup limit, on some container/Node combinations —
 *   and it fails in the dangerous direction, overestimating capacity. It is *verified* correct on
 *   the runner this was written for: `_fixtures.ts` reports the same 4,917 MiB, and that is the
 *   figure the suite actually exhausted. A future runner where the two disagree needs
 *   `CADRE_E2E_WORKERS`.
 * - Nothing here reserves headroom for the OS, vite and the test runner, and nothing subtracts what
 *   a *neighbouring* job is already using. `freemem()` would, but it is sampled once at config load
 *   and would make the worker count differ run to run — a worse trade than a fixed rule with an
 *   override.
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
 * Total RAM a single Chromium-plus-Monaco worker is assumed to want. See the note above: derived
 * from the run where three did not fit in 4,917 MiB.
 */
export const MIB_PER_WORKER = 2048;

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
