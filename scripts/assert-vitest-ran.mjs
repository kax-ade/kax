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
 *
 * # Why a floor alone is not enough either
 *
 * A floor proves **cardinality, not preservation**. Once a twelfth case exists, deleting one of the
 * original eleven still leaves eleven and the guard passes — so the suite can be substituted a case
 * at a time while every run stays green. Codex pointed that out. Each `--require <substring>`
 * therefore pins one case that must be among the ones that passed, which keeps the floor additive
 * while making *replacement* visible. Name the load-bearing few, not the whole list: this is a fence
 * against silent erosion, not a second copy of the suite.
 *
 *     assert-vitest-ran.mjs report.json 11 --require "forwards a user's frame" --require "1009"
 */
import { readFileSync } from "node:fs";

const argv = process.argv.slice(2);
/** @type {string[]} */
const required = [];
/** @type {string[]} */
const positional = [];
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--require") {
    const value = argv[i + 1];
    if (value === undefined) {
      console.error("--require needs a substring of a test title");
      process.exit(2);
    }
    required.push(value);
    i += 1;
  } else {
    positional.push(String(argv[i]));
  }
}
const [reportPath, rawMinimum] = positional;
if (reportPath === undefined || rawMinimum === undefined) {
  console.error("usage: assert-vitest-ran.mjs <report.json> <minimum-tests> [--require <title substring>]...");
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
    title: assertion.title ?? "",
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

// Substitution, which the floor above cannot see: an eleven-case floor is still met after a twelfth
// case is added and one of the original eleven is deleted.
const missing = required.filter((needle) => !passed.some((one) => one.title.includes(needle)));
if (missing.length > 0) {
  console.error(
    `::error::${missing.length} required test(s) did not pass in this run, so the suite has been ` +
      "substituted rather than extended. Renamed, deleted, or no longer reached:",
  );
  for (const needle of missing) console.error(`  required, absent: ${needle}`);
  console.error("  present:");
  for (const one of passed) console.error(`    ${one.title}`);
  process.exit(1);
}

console.log(
  `${passed.length} tests ran and passed (floor ${minimum}), none skipped` +
    `${required.length > 0 ? `, and all ${required.length} required title(s) among them` : ""}.`,
);
