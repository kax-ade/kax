import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import config from "../../playwright.config.js";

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
 * *heaviest* cases in the suite run beside each other. In the two runs below the cases that ran at
 * once were **adjacent in declaration order** — which is what Playwright's dispatcher was observed
 * to do, not a guarantee it makes, and sharding or a scheduler change could pair them differently.
 * Either way, adjacent cases in one file are the ones that do the same expensive thing.
 *
 * `rollback.spec.ts` is where that bit. Its cases boot a workbench, rewrite VS Code's editor memento
 * in IndexedDB from a neutral page, and boot again — 1.8 whole-workbench boots per case, against at
 * most 1.05 everywhere else in the directory. Two CI runs then failed *positionally*: at three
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
 * # What this cannot do, stated accurately
 *
 * It counts call sites in source with regexes, having first stripped comments — so a `gotoScenario(`
 * inside prose cannot inflate a count, which an earlier draft of this claimed was impossible and was
 * not. What remains is genuinely approximate in **both** directions, and is a heuristic rather than a
 * measurement:
 *
 * - it **under**-counts a boot reached through a shared helper (one site, many cases), a boot in a
 *   loop, and any spelling not in {@link BOOT_CALLS} — `page.reload()`, a URL held in a variable;
 * - it **over**-counts a call site inside a spec-local helper that no case reaches, and a boot in a
 *   string literal.
 *
 * It also cannot see *where* a `test.describe.configure` sits: a file that declares one inside a
 * nested `describe` while heavy cases sit outside it will satisfy this rule without being protected.
 * Answering that needs a parser, and the rule is a tripwire rather than a proof. If it ever misjudges
 * a spec, the fix is to serialise that spec or to widen the patterns — not to add an exception list,
 * which would make the next silent revert indistinguishable from a deliberate decision.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_ROOT = path.resolve(HERE, "../..");
const E2E_DIR = path.join(CLIENT_ROOT, "e2e");

/** Boots of a whole workbench, however the spec spells it. */
const BOOT_CALLS = /\bgotoScenario\s*\(|\breloadWorkbench(?:ForRestore)?\s*\(|\.goto\(\s*["'`]\/index\.html/g;

/**
 * `test("…")` and the modifiers that also *declare* a case, as an allowlist. A denylist was tried
 * and let `test.step("…")` and a titled `test.beforeEach("…", fn)` count as cases, either of which
 * dilutes the ratio and hides exactly the file this rule is looking for.
 */
const TEST_DECLARATIONS = /(?<![\w.])test(?:\.(?:only|skip|fixme|fail))?\(\s*["'`]/g;

/**
 * The opt-out this rule requires, as Playwright spells it. `mode` need not be the first key —
 * `{ retries: 1, mode: "default" }` is valid and an earlier anchored version rejected it.
 */
const SERIAL_DECLARATION = /test\.describe\.configure\(\s*\{[^}]*\bmode\s*:\s*["'](?:default|serial)["']/;

/** Boots per case above which a spec must not run its own cases concurrently. See the note above. */
const MAX_BOOTS_PER_TEST = 1.5;

/**
 * Blank out comments so prose cannot be mistaken for code. Replaced with spaces rather than removed
 * so nothing on either side of a comment is accidentally joined into a new token.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (match) => match.replace(/[^\n]/g, " "));
}

function countMatches(source: string, pattern: RegExp): number {
  return source.match(new RegExp(pattern.source, pattern.flags))?.length ?? 0;
}

/** The spec file a `testMatch`/`testIgnore` pattern names, from its trailing `name\.spec\.ts$`. */
function specNamedBy(pattern: unknown): string {
  const text = String(pattern ?? "");
  // The one trailing `${name}.spec.ts$` each pattern ends with, in either escaping.
  const found = /([\w-]+)\\.spec\\.ts\$/.exec(text);
  expect(found, `a test pattern this test cannot read: ${text}`).toBeTruthy();
  return `${found![1]}.spec.ts`;
}

/**
 * The specs the `chromium` project sweeps: every `e2e/` file it is not told to ignore. The three with
 * configs of their own (`workers: 1`, where this rule is vacuous) and the `timing` project's spec are
 * read out of that `testIgnore` rather than duplicated, so the lists cannot drift apart.
 *
 * Read from the imported config, so a spec name in a comment cannot exempt a live spec. The entry
 * count is cross-checked against the project's own source for the same reason: recognising two
 * entries of three would otherwise look exactly like recognising all of them.
 */
function mainSuiteSpecs(): string[] {
  const chromium = config.projects?.find((project) => project.name === "chromium");
  expect(chromium, "playwright.config.ts should have a `chromium` project").toBeTruthy();
  // The sweep is "every file in e2e/ minus testIgnore". A `testMatch` here would narrow it in a way
  // this helper does not model, so the shape is enforced rather than half-read.
  expect(chromium!.testMatch, "the chromium project sweeps e2e/; give it no testMatch").toBeUndefined();
  const patterns = [chromium!.testIgnore].flat().filter((pattern) => pattern !== undefined);
  // The file selection is spread over `testMatch` in one project and `testIgnore` here, so both are
  // asserted to be exact counts: recognising two of three would otherwise look like all of them.
  // Counted inside this project's own entry, because another project's `testMatch` is one of the same
  // shapes and would otherwise inflate the count.
  const projects = /projects:\s*\[([\s\S]*?)\n {2}\],/.exec(
    readFileSync(path.join(CLIENT_ROOT, "playwright.config.ts"), "utf8"),
  )?.[1];
  expect(projects, "playwright.config.ts should have a readable projects array").toBeTruthy();
  const chromiumBlock = projects!.split(/\n\s*\{\s*\n\s*name: /).find((block) => block.startsWith('"chromium"'));
  expect(chromiumBlock, "the chromium project should be its own entry").toBeTruthy();
  const declared = countMatches(chromiumBlock!, /spec\\\.ts\$\//g);
  expect(patterns.length, `every testIgnore entry should be read, not ${patterns.length} of ${declared}`).toBe(
    declared,
  );
  const ignored = new Set(patterns.map(specNamedBy));
  return readdirSync(E2E_DIR)
    .filter((name) => name.endsWith(".spec.ts"))
    .filter((name) => !ignored.has(name));
}

/**
 * The specs `playwright.config.ts` runs in a project of their own, after the rest.
 *
 * One today: `timing`, which holds the roster spec whose wall-clock budget cannot be measured beside
 * other workers (see that project's comment). It is in the suite - so the rule above still applies to
 * it - but it is not swept by the `chromium` project, so it has to be counted here.
 *
 * Read from the imported config rather than its text: the project pattern, the sweep's own ignore list
 * and the file selection are three shapes, and a source scan has to re-derive each. Checked both ways:
 * the file a project names must exist, and the sweep must genuinely not have picked it up, so a project
 * over a swept file is not counted twice and a project over a typo does not drop a spec.
 */
function ownProjectSpecs(): string[] {
  const swept = new Set(mainSuiteSpecs());
  const own: string[] = [];
  for (const project of config.projects ?? []) {
    if (project.name === "chromium") continue;
    // An own project is "exactly the file its testMatch names". A `testIgnore` could quietly take
    // that file back out, and this helper would still count it as running - so it is refused.
    expect(project.testIgnore, `project "${project.name}" selects by testMatch alone; give it no testIgnore`).toBeUndefined();
    const names = [project.testMatch].flat().filter((pattern) => pattern !== undefined).map(specNamedBy);
    expect(names.length, `project "${project.name}" should name exactly one spec`).toBe(1);
    for (const name of names) {
      expect(readdirSync(E2E_DIR), `project "${project.name}" names ${name}, which is not in e2e/`).toContain(
        name,
      );
      expect(swept.has(name), `${name} is swept by the chromium project already, so a project of its own is not what runs it`).toBe(
        false,
      );
      own.push(name);
    }
  }
  return own;
}

/** What a full `pnpm test:e2e` runs: the swept specs, plus every project's own. */
function allSuiteSpecs(): string[] {
  return [...new Set([...mainSuiteSpecs(), ...ownProjectSpecs()])];
}

describe("e2e parallelism hygiene", () => {
  const specs = allSuiteSpecs();

  it("runs every spec in e2e/, in some project", () => {
    // The hole a project exclude opens: a spec taken out of the sweep and given to no project runs
    // nowhere, and every rule below still passes because it was never counted. The top-level
    // `testIgnore` is the only legitimate exclusion, and it is the three files on their own configs.
    const excluded = new Set(
      [config.testIgnore].flat().filter((pattern) => pattern !== undefined).map(specNamedBy),
    );
    const run = new Set(allSuiteSpecs());
    const missing = readdirSync(E2E_DIR)
      .filter((name) => name.endsWith(".spec.ts"))
      .filter((name) => !excluded.has(name) && !run.has(name));
    expect(missing, "no project runs these specs").toEqual([]);
  });

  it("finds the suite it is meant to be guarding", () => {
    // A glob that matched nothing would make every assertion below vacuously true.
    expect(specs).toContain("rollback.spec.ts");
    expect(specs.length).toBeGreaterThan(5);
    // And the exclusions are real, rather than an empty set that lets everything past.
    expect(specs).not.toContain("packaged.spec.ts");
  });

  it.each(specs)("%s runs its own cases serially if each boots more than one workbench", (name) => {
    const source = stripComments(readFileSync(path.join(E2E_DIR, name), "utf8"));
    const tests = countMatches(source, TEST_DECLARATIONS);
    if (tests === 0) return;
    const boots = countMatches(source, BOOT_CALLS);
    if (boots <= tests * MAX_BOOTS_PER_TEST) return;

    expect(
      SERIAL_DECLARATION.test(source),
      `e2e/${name} boots ${boots} workbenches across ${tests} cases (${(boots / tests).toFixed(2)} each), ` +
        `which is above the ${MAX_BOOTS_PER_TEST} per case this suite is green at. Under playwright.config.ts's ` +
        `fullyParallel its cases can run at once, which is what timed out runs 32167594443 and 32229004891. ` +
        `Add \`test.describe.configure({ mode: "default" })\` at the top of the file.`,
    ).toBe(true);
  });
});
