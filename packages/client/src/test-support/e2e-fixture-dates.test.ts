import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * **A session fixture may not be dated by a timestamp written into the source.**
 *
 * A hygiene rule over the e2e directory rather than a test of product code, the same shape as
 * `e2e-parallelism.test.ts` and for the same reason: what it protects is one token in a spec file
 * that reads like an ordinary constant, costs nothing to write, and turns CI red weeks later on a
 * day nobody associates with the commit.
 *
 * # What it is protecting
 *
 * The sidebar narrows every machine's session list to **the last seven days by default**
 * (`DEFAULT_MACHINE_SESSION_VIEW` in `store/machineSessionView.ts`), and the horizon is measured on
 * `lastActivityAt` — which is the summary's `modifiedAt` whenever the daemon supplies one. So
 *
 * ```ts
 * modifiedAt: "2026-08-10T12:30:00.000Z",
 * ```
 *
 * is not a fixed input. It is an input that decays, on a schedule, into a session the chat list is
 * *correct* to hide.
 *
 * That is not hypothetical. `app-boot.spec.ts` × 4 and `session-mode-badge-layer.spec.ts` × 2 were
 * written inside the window and went red once the calendar passed it — six failures on `main`, on
 * two different operating systems, reported as `the daemon's session never reached the chat list`
 * while the pane underneath them was saying `No sessions in the last 7 days` beside a `Show all`
 * button. They were dismissed as environmental three times, because "it reproduces on unmodified
 * `main` too" is what a clock-dependent failure looks like from every angle except the right one.
 * `packaged.spec.ts` held the same expired literal and nobody had noticed, because it is excluded
 * from the default suite.
 *
 * # The rule
 *
 * `startedAt` and `modifiedAt` are dated **relative to the run** — `minutesAgo()` from
 * `src/scenarios/seed.ts`, which is what the scenario fixtures already use. A spec that genuinely
 * needs a session outside the horizon still can: compute it (`new Date(Date.now() - …)`), which is
 * an explicit arithmetic act a reader can see the intent of, rather than a literal whose relationship
 * to today is invisible.
 *
 * # What this cannot do, stated accurately
 *
 * It reads source text with a regex, having first blanked out comments so prose cannot trip it. So it
 * catches the literal spelling that has actually bitten twice and nothing cleverer: a date held in a
 * variable, one built by `new Date("2026-08-10")`, or a fixture assembled by a helper all pass. It is
 * a tripwire on the shape of the mistake, not a proof about the values. Widen the pattern if a new
 * spelling appears; do not add an exception list, which is how the next silent expiry becomes
 * indistinguishable from a deliberate choice.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const E2E_DIR = path.resolve(HERE, "../..", "e2e");

/**
 * `startedAt: "…"` / `modifiedAt: "…"`, in any quote style, with the key quoted or not.
 *
 * The *string literal* is the whole of what is being rejected — not "a literal that parses as a
 * date": every value these two fields take is an ISO instant, so any literal at all is either a
 * timestamp frozen into the source or a typo, and both want the same answer. The property name is
 * what makes it a session's date rather than some unrelated text. `ts:` is deliberately not
 * included: a transcript event's stamp only decides the row's date for a summary with no
 * `modifiedAt` at all, so a rule over it would flag far more than it protects.
 *
 * `["']?` on the key because `"modifiedAt": "…"` is the same object literal and would otherwise walk
 * straight past. Raised by an independent review.
 */
const LITERAL_DATE = /(["']?)\b(startedAt|modifiedAt)\1\s*:\s*(["'`])([^"'`]*)\3/g;

/**
 * Blank out comments so prose cannot be mistaken for code — including the example in this rule's own
 * documentation, which is quoted in a comment inside a spec nowhere but here. Replaced with spaces
 * rather than removed so nothing on either side is joined into a new token.
 *
 * `(?<!:)` before the line comment, unlike the sibling rule in `e2e-parallelism.test.ts`: without it
 * the `//` in a `"https://…"` string blanks the rest of that line, and a fixture field sharing a line
 * with a URL would go unscanned. The cost is a comment written immediately after a colon
 * (`foo: // why`) surviving into the scan, which can only ever produce a *false alarm* — the
 * direction a tripwire should fail in.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/[^\n]*/g, (match) => match.replace(/[^\n]/g, " "));
}

/**
 * Every spec Playwright would collect, **including one in a subdirectory**.
 *
 * `testDir: "e2e"` is recursive, so a flat `readdirSync` would have left `e2e/whatever/foo.spec.ts`
 * unguarded the day somebody made a folder. The directory is flat today; the rule should not depend
 * on it staying that way. Raised by an independent review.
 */
function specFiles(dir: string = E2E_DIR, prefix = ""): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      found.push(...specFiles(full, `${prefix}${name}/`));
    } else if (name.endsWith(".spec.ts")) {
      found.push(`${prefix}${name}`);
    }
  }
  return found;
}

describe("e2e session-fixture dates", () => {
  const specs = specFiles();

  it("finds the suite it is meant to be guarding", () => {
    // A glob that matched nothing would make the assertion below vacuously true.
    expect(specs).toContain("app-boot.spec.ts");
    // Every spec, not only the ones the default config runs: an expired literal in `packaged.spec.ts`
    // is the same defect, merely one nobody is watching.
    expect(specs).toContain("packaged.spec.ts");
    // Only enough to prove the walk found a suite rather than one lucky file; the same floor the
    // sibling rule uses. A count tied to today's total would fail on a deletion for no date-related
    // reason. Raised by an independent review.
    expect(specs.length).toBeGreaterThan(5);
  });

  it("dates every session fixture relative to the run, not to a date in the source", () => {
    const offenders: string[] = [];
    for (const name of specs) {
      const source = stripComments(readFileSync(path.join(E2E_DIR, name), "utf8"));
      for (const match of source.matchAll(LITERAL_DATE)) {
        offenders.push(`${name}: ${match[2]}: "${match[4]}"`);
      }
    }
    expect(
      offenders,
      [
        "A session fixture is dated by a string literal. The chat list hides anything outside the",
        "last seven days by default, so this spec will pass until the calendar moves past it and then",
        "fail with a message about the chat list rather than about the date. Use `minutesAgo()` from",
        "src/scenarios/seed.ts, or compute the instant if you mean it to be old:",
        "",
        ...offenders.map((offender) => `  ${offender}`),
      ].join("\n"),
    ).toEqual([]);
  });
});
