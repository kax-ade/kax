import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * **A spec whose cases each boot more than one workbench must opt out of `fullyParallel`.**
 *
 * This is a hygiene rule over the e2e directory rather than a test of product code, in the spirit of
 * `scripts/check-workflow-container-hygiene.mjs`: it exists because the thing it protects is a
 * single line in a spec file that reads like an oversight, and deleting it costs nothing locally and
 * turns CI red twenty-three minutes later.
 *
 * # What it is protecting
 *
 * `playwright.config.ts` sets `fullyParallel`, so a file's own cases are dispatched to different
 * workers. That is worth a 2.4x on this suite and is not in question. What it also does is let the
 * *heaviest* cases in the suite run beside each other, because under `fullyParallel` the jobs go out
 * in declaration order and N workers therefore run N **adjacent** cases — and adjacent cases in one
 * file are, almost by definition, the ones that do the same expensive thing.
 *
 * `rollback.spec.ts` is where that bit. Its cases boot a workbench, rewrite VS Code's editor memento
 * in IndexedDB from a neutral page, and boot again — 1.8 whole-workbench boots per case, against at
 * most 1.0 everywhere else in the directory. Two CI runs then failed *positionally*: at three
 * workers the three adjacent memento-rewriting cases all timed out (run 32167594443), and at two
 * workers the adjacent pair of them did (run 32229004891). The file-parallel run before
 * `fullyParallel`, on the same runner at a higher worker count, was green.
 *
 * # The threshold, and why it is where it is
 *
 * The measured distribution over the directory is not a gradient with a judgement call in it — it is
 * one outlier and a cluster:
 *
 * ```
 * rollback.spec.ts   1.80      <- the file that failed
 * terminal.spec.ts   1.05
 * scenarios.spec.ts  1.05
 * workbench.spec.ts  0.99      ... and everything else at or below 1.00
 * ```
 *
 * So {@link MAX_BOOTS_PER_TEST} is 1.5, in the middle of an empty gap three quarters of a boot wide.
 * A threshold of exactly 1.0 was tried first and flagged `terminal` and `scenarios` at 1.05 — files
 * that are one setup helper over the line, have never failed this way, and would have been serialised
 * for nothing. A rule that cries wolf on a third of the suite gets an exception list bolted to it
 * within a month, and an exception list is how the line this protects goes missing.
 *
 * # What this cannot do
 *
 * Counting call sites in source is a heuristic: a boot inside a shared helper is one site however
 * many cases reach it, and a boot in a loop is one site too. It under-counts rather than over-counts,
 * so it can miss a heavy file — it cannot invent one. If it ever misjudges a spec, the fix is to
 * serialise that spec or to widen {@link BOOT_CALLS}, not to weaken the threshold: an exception list
 * would make the next silent revert indistinguishable from a deliberate decision.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_ROOT = path.resolve(HERE, "../..");
const E2E_DIR = path.join(CLIENT_ROOT, "e2e");

/** Boots of a whole workbench, however the spec spells it. */
const BOOT_CALLS = /\bgotoScenario\(|\breloadWorkbench(?:ForRestore)?\(|\.goto\(\s*["'`]\/index\.html/g;

/**
 * `test("…")` and its modifiers, but never `test.describe("…")` — a describe block is not a case,
 * and counting it would dilute exactly the files this rule is looking for.
 */
const TEST_DECLARATIONS = /(?<![\w.])test(?:\.(?!describe)\w+)*\(\s*["'`]/g;

/** The opt-out this rule requires, as Playwright spells it. */
const SERIAL_DECLARATION = /test\.describe\.configure\(\s*\{\s*mode:\s*["'](?:default|serial)["']/;

/** Boots per case above which a spec must not run its own cases concurrently. See the note above. */
const MAX_BOOTS_PER_TEST = 1.5;

function countMatches(source: string, pattern: RegExp): number {
  return source.match(new RegExp(pattern.source, pattern.flags))?.length ?? 0;
}

/**
 * The specs the **main** config actually runs. The other three have their own configs at
 * `workers: 1`, where this rule is vacuous, and they are read out of `testIgnore` rather than
 * duplicated so the two lists cannot drift apart.
 */
function mainSuiteSpecs(): string[] {
  const config = readFileSync(path.join(CLIENT_ROOT, "playwright.config.ts"), "utf8");
  const ignored = new Set(
    [...config.matchAll(/\[\\\\\/\]([\w-]+)\\\.spec\\\.ts\$/g)].map((match) => `${match[1]}.spec.ts`),
  );
  expect(ignored.size, "testIgnore entries should be readable from playwright.config.ts").toBeGreaterThan(0);
  return readdirSync(E2E_DIR)
    .filter((name) => name.endsWith(".spec.ts"))
    .filter((name) => !ignored.has(name));
}

describe("e2e parallelism hygiene", () => {
  const specs = mainSuiteSpecs();

  it("finds the suite it is meant to be guarding", () => {
    // A glob that matched nothing would make every assertion below vacuously true.
    expect(specs).toContain("rollback.spec.ts");
    expect(specs.length).toBeGreaterThan(5);
  });

  it.each(specs)("%s runs its own cases serially if each boots more than one workbench", (name) => {
    const source = readFileSync(path.join(E2E_DIR, name), "utf8");
    const tests = countMatches(source, TEST_DECLARATIONS);
    if (tests === 0) return;
    const boots = countMatches(source, BOOT_CALLS);
    if (boots <= tests * MAX_BOOTS_PER_TEST) return;

    expect(
      SERIAL_DECLARATION.test(source),
      `e2e/${name} boots ${boots} workbenches across ${tests} cases (${(boots / tests).toFixed(2)} each), ` +
        `which is above the ${MAX_BOOTS_PER_TEST} per case this suite is green at. Under playwright.config.ts's fullyParallel its ` +
        `adjacent cases would run at once, which is what timed out runs 32167594443 and 32229004891. ` +
        `Add \`test.describe.configure({ mode: "default" })\` at the top of the file.`,
    ).toBe(true);
  });
});
