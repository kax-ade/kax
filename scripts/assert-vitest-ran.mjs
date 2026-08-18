#!/usr/bin/env node
/**
 * `assert-vitest-ran.mjs <report.json> <minimum>` — the tests in a vitest JSON report actually ran.
 *
 * # Why a green vitest run is not enough
 *
 * The suites this guards are gated on an environment variable, and a gate that stops being
 * satisfied turns them into a **pass**, not a failure: `describe.skipIf` collects the cases, skips
 * every one, and exits 0. A workflow step that only checks the exit code therefore reports success
 * for the precise gap it was added to close, which is what #245 is about.
 *
 * # The trap, measured
 *
 * The obvious guard is vitest's own summary, and **its top-level counters cannot be used for this.**
 * With `GO_RELAY_CONFORMANCE` unset, the console says `Tests 11 skipped (11)` while the JSON report
 * from the same run says:
 *
 *     { "numTotalTests": 11, "numPassedTests": 11, "numPendingTests": 0, "success": true }
 *
 * — eleven "passed" tests, none pending. (vitest 1.6.1.) Only the per-case
 * `testResults[].assertionResults[].status` distinguishes the two, reporting `"skipped"` where the
 * counters report a pass, so that is what this reads. A guard written against `numPassedTests` would
 * have been green in exactly the situation it exists to catch.
 *
 * `<minimum>` is a floor rather than an equality: a new case in the suite should not fail the
 * workflow, but a suite that quietly shrinks to nothing should.
 */
import { readFileSync } from "node:fs";

const [reportPath, rawMinimum] = process.argv.slice(2);
if (reportPath === undefined || rawMinimum === undefined) {
  console.error("usage: assert-vitest-ran.mjs <report.json> <minimum-tests>");
  process.exit(2);
}
const minimum = Number(rawMinimum);

/** @type {{ testResults?: { name?: string, assertionResults?: { status?: string, title?: string }[] }[] }} */
let report;
try {
  report = JSON.parse(readFileSync(reportPath, "utf8"));
} catch (error) {
  // A missing or unparseable report is a failure and not an excuse to pass: it means the run died
  // before the reporter wrote anything, or wrote it somewhere else.
  console.error(`::error::could not read the vitest report at ${reportPath}: ${String(error)}`);
  process.exit(1);
}

const cases = (report.testResults ?? []).flatMap((file) =>
  (file.assertionResults ?? []).map((assertion) => ({
    where: `${file.name ?? "?"} › ${assertion.title ?? "?"}`,
    status: assertion.status ?? "unknown",
  })),
);

const passed = cases.filter((one) => one.status === "passed");
const skipped = cases.filter((one) => one.status === "skipped" || one.status === "pending" || one.status === "todo");

if (skipped.length > 0) {
  console.error(
    `::error::${skipped.length} of ${cases.length} tests were skipped, so this step proved nothing about them. ` +
      "The gate that makes them run is no longer satisfied.",
  );
  for (const one of skipped) console.error(`  skipped: ${one.where}`);
  process.exit(1);
}

if (passed.length < minimum) {
  console.error(
    `::error::${passed.length} tests passed, fewer than the ${minimum} expected. The suite was renamed, ` +
      "moved, or trimmed - a filter that matches nothing also exits 0.",
  );
  process.exit(1);
}

console.log(`${passed.length} tests ran and passed (floor ${minimum}), none skipped.`);
