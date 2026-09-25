// Tests for scripts/ci-verdict.mjs. Run with `node --test scripts/`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { BOT, SETTLE_MS, decide } from "./ci-verdict.mjs";

const run = (id, status, conclusion, event = "push", actor = "someone") => ({ id, status, conclusion, event, actor });
const OLD = SETTLE_MS + 1;

test("a settled head with no run at all is dispatched", () => {
  assert.equal(decide({ runs: [], headAgeMs: OLD }).dispatch, true);
});

test("a settled head whose runs were cancelled or never started is dispatched", () => {
  const { dispatch, why } = decide({
    runs: [run(1, "completed", "cancelled"), run(2, "completed", "startup_failure")],
    headAgeMs: OLD,
  });
  assert.equal(dispatch, true);
  assert.match(why, /1 cancelled, 2 startup_failure/);
});

test("a head younger than the settle window is left alone, since its push run may not exist yet", () => {
  assert.equal(decide({ runs: [], headAgeMs: SETTLE_MS - 1 }).dispatch, false);
});

test("a young head whose push run already ended without a verdict is dispatched at once", () => {
  // The settle window waits for a push run to appear; this one has appeared and been cancelled.
  assert.equal(decide({ runs: [run(1, "completed", "cancelled")], headAgeMs: 2 * 60 * 1000 }).dispatch, true);
});

test("a young head with only a manual run still waits, since its push run may yet appear", () => {
  const runs = [run(1, "completed", "cancelled", "workflow_dispatch")];
  assert.equal(decide({ runs, headAgeMs: SETTLE_MS - 1 }).dispatch, false);
});

test("a head with a verdict, green or red, is left alone", () => {
  for (const conclusion of ["success", "failure", "timed_out"]) {
    const runs = [run(1, "completed", "cancelled"), run(2, "completed", conclusion)];
    assert.equal(decide({ runs, headAgeMs: OLD }).dispatch, false, conclusion);
  }
});

test("a head whose run is still queued, pending or running is left alone", () => {
  for (const status of ["queued", "pending", "waiting", "in_progress", "requested"]) {
    assert.equal(decide({ runs: [run(1, status, null)], headAgeMs: OLD }).dispatch, false, status);
  }
});

test("a dispatched run is a verdict like a push's", () => {
  assert.equal(decide({ runs: [run(1, "completed", "success", "workflow_dispatch")], headAgeMs: OLD }).dispatch, false);
  assert.equal(decide({ runs: [run(1, "in_progress", null, "workflow_dispatch")], headAgeMs: OLD }).dispatch, false);
});

test("at most one automatic dispatch per head: a second no-verdict ending needs a person", () => {
  const runs = [run(1, "completed", "cancelled"), run(2, "completed", "cancelled", "workflow_dispatch", BOT)];
  const { dispatch, why } = decide({ runs, headAgeMs: OLD });
  assert.equal(dispatch, false);
  assert.match(why, /needs a person/);
  // A dispatch someone made by hand is not this workflow's, so it does not use up the one retry.
  const manual = [run(1, "completed", "cancelled", "workflow_dispatch", "a-maintainer")];
  assert.equal(decide({ runs: manual, headAgeMs: OLD }).dispatch, true);
});

test("pull request runs never count, even on a fork branch called main", () => {
  const runs = [run(1, "completed", "success", "pull_request"), run(2, "in_progress", null, "pull_request_target")];
  assert.equal(decide({ runs, headAgeMs: OLD }).dispatch, true);
});
