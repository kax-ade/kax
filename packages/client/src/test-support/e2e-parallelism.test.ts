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

/**
 * The specs the **main** config actually runs. The other three have their own configs at
 * `workers: 1`, where this rule is vacuous, and they are read out of `testIgnore` rather than
 * duplicated so the two lists cannot drift apart.
 *
 * Scoped to the `testIgnore` array rather than matched across the whole config, so a spec name in a
 * comment elsewhere in the file cannot quietly exempt a live spec from this rule. The entry count is
 * cross-checked for the same reason: recognising two entries of three would otherwise look exactly
 * like recognising all of them.
 */
function mainSuiteSpecs(): string[] {
  const config = readFileSync(path.join(CLIENT_ROOT, "playwright.config.ts"), "utf8");
  // Up to a `]` that starts its own line: the entries are regex literals containing `]` themselves,
  // so a non-greedy match to the first `]` would stop inside the first one.
  const block = /testIgnore:\s*\[([\s\S]*?)\n\s*\]/.exec(config)?.[1];
  expect(block, "playwright.config.ts should have a readable testIgnore array").toBeTruthy();
  // `spec\.ts$` as it is *written* in the config: these are regex literals, so the dots are escaped
  // in the source text and a search for a plain `.spec.ts` finds nothing at all.
  const declared = countMatches(block!, /spec\\\.ts\$/g);
  const ignored = new Set(
    [...block!.matchAll(/\[\\\\\/\]([\w-]+)\\\.spec\\\.ts\$/g)].map((match) => `${match[1]}.spec.ts`),
  );
  expect(ignored.size, `every testIgnore entry should be recognised, not ${ignored.size} of ${declared}`).toBe(
    declared,
  );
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
