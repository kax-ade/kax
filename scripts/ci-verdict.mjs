/**
 * Does `main`'s head need a `CI` run dispatched for it? The decision behind `ci-verdict.yml`.
 *
 * `ci.yml` keeps `main` pushes in one concurrency group, and that group's running run always
 * finishes, so `main` gets a verdict about once per run length however fast merges land. What can
 * still leave the head with **no** verdict is a run that ended without one: cancelled by hand, a
 * `startup_failure`, or a run whose jobs were cancelled rather than failed. Only then is a run
 * dispatched, and only once per head.
 *
 * Deliberately *not* "run every few hours": a repeat run on a head that already has a verdict adds
 * no information about a merge, and #735's "20 consecutive green runs" would become a measure of
 * how long `main` sat idle.
 */

/** Conclusions that are a verdict on the commit. `cancelled`, `skipped` and `startup_failure` are not. */
export const VERDICTS = new Set(["success", "failure", "timed_out"]);

/**
 * How old the head must be before its missing run counts as missing. GitHub creates a push's run
 * seconds after the push, and minutes after it when Actions is degraded; dispatching inside that
 * window would start a second full gate beside the push run that was about to appear.
 *
 * So it applies only while the head has **no push run**: once one exists and has ended without a
 * verdict, there is nothing left to wait for. That matters since this also runs when a `CI` run
 * ends (`workflow_run`) rather than only on a schedule -- a push run cancelled two minutes after
 * its merge would otherwise be declined for being young, and nothing would come back to it.
 */
export const SETTLE_MS = 15 * 60 * 1000;

/** The account a `GITHUB_TOKEN` dispatch is made as, i.e. this workflow's own earlier dispatches. */
export const BOT = "github-actions[bot]";

/**
 * @param {object} input
 * @param {Array<{ id: number, status: string, conclusion: string | null, event: string, actor?: string }>} input.runs
 *   `CI` runs on branch `main` for the head commit
 * @param {number} input.headAgeMs how long ago the head was committed (for a merge, when it merged)
 * @returns {{ dispatch: boolean, why: string }}
 */
export function decide({ runs: all, headAgeMs }) {
  // A fork's pull request from a branch it calls `main` has `head_branch: main` too.
  const runs = all.filter((run) => run.event !== "pull_request" && run.event !== "pull_request_target");
  const inFlight = runs.find((run) => run.status !== "completed");
  if (inFlight) return { dispatch: false, why: `run ${inFlight.id} (${inFlight.event}) is ${inFlight.status}` };
  const verdict = runs.find((run) => VERDICTS.has(run.conclusion));
  if (verdict) return { dispatch: false, why: `run ${verdict.id} (${verdict.event}) concluded ${verdict.conclusion}` };
  const seen = runs.map((run) => `${run.id} ${run.conclusion}`).join(", ") || "none";
  const ours = runs.find((run) => run.event === "workflow_dispatch" && run.actor === BOT);
  if (ours) {
    return {
      dispatch: false,
      why: `this workflow already dispatched run ${ours.id} for the head and it ended ${ours.conclusion}; `
        + `that needs a person, not another run (runs: ${seen})`,
    };
  }
  if (headAgeMs < SETTLE_MS && !runs.some((run) => run.event === "push")) {
    return { dispatch: false, why: `the head is ${Math.round(headAgeMs / 60000)} min old, so its push run may not exist yet` };
  }
  return { dispatch: true, why: `no run on the head reached a verdict (runs: ${seen})` };
}
