#!/usr/bin/env node
/**
 * Every container a workflow starts by **fixed name** is removed before the job starts it *and*
 * after the job finishes with it — or this fails.
 *
 * # The failure mode it exists to end
 *
 * `services-image.yml` boots `cadre-api`, `cadre-relay` and `cadre-web` with `docker run --name`,
 * and had no teardown at all: its last step was `Logs`, which reads the containers and leaves them.
 * That was harmless for as long as `runs-on` was `ubuntu-latest`, because a GitHub-hosted runner is
 * destroyed after the job and a leftover container cannot outlive it. #298 moved the job to
 * `[self-hosted, Linux, X64, build]`, which is persistent, and the job broke on its very next run:
 *
 *     docker: Error response from daemon: Conflict. The container name "/cadre-api" is already in
 *     use by container "5cf6760a..."
 *
 * Every run of the workflow failed that way for a day, on both runners, until each was swept.
 *
 * The bug was not in the docker commands. It was that the workflow was written against an
 * assumption — "the machine is thrown away afterwards" — which one line of YAML silently revoked.
 * A `runs-on` change is a one-word diff that cannot be reviewed for this without knowing every
 * `docker run` in the file, so this is the mechanism rather than another round of care.
 *
 * # Exactly what it checks, and exactly what it does not
 *
 * For every `.github/workflows/*.yml` job, it collects the container names started by
 * `docker run ... --name <n>` and requires, for each name:
 *
 *   1. **Pre-flight.** A step *before* the first step that starts anything removes every one of
 *      them. This is the half that recovers a machine already holding leftovers; a teardown added
 *      today does nothing about a container sitting on a runner from yesterday.
 *   2. **Teardown.** A step *after* the last step that starts one removes every one of them, and
 *      carries `if: always()`. Without the condition it is skipped on exactly the runs that leave
 *      the mess — the failing ones.
 *   3. **Log order.** That teardown comes after every step that runs `docker logs`, so removal
 *      cannot eat the output that explains a failure.
 *
 * **Not checked, deliberately:**
 *
 *   - **Runner-managed `services:` containers.** The runner names those itself
 *     (`8ec3083f..._postgres17alpine_4e86cb`), labels them, and removes them in its own post-job
 *     hook. They are not a `docker run` and they are not this script's business.
 *   - **Containers started without `--name`.** Docker assigns a random name, so they cannot
 *     collide; they still leak, but they leak invisibly rather than wedging the next run, and
 *     catching that needs a docker daemon rather than a parser.
 *   - **Host ports.** `--network host` means these containers also hold 8788/8790/8080, which is
 *     the reason renaming per-run would not have been a fix. Proving no two workflows want the same
 *     port needs the fleet's shape (how many runner agents per machine), which is not in this repo.
 *   - **Anything a lexical scan cannot see.** A name in a shell variable, a matrix expansion, or a
 *     `docker run` inside a script this file does not read. The scanner takes literal names only,
 *     and reports a `--name` it cannot resolve rather than skipping it.
 *
 * So the claim is: *a workflow cannot start a fixed-name container without removing it on both
 * sides.* It is **not**: *no workflow in this repository can leave state on a runner.*
 *
 * Run it: `pnpm check:workflow-containers`, or the `node` job's step of the same name.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");

/** `--name foo`, `--name=foo`, and the quoted spellings of both. */
const RUN_NAME = /--name[=\s]+(?:"([^"]+)"|'([^']+)'|(\S+))/g;
/** A literal name is one a runner will see verbatim: no `$`, no `${{ }}`, no glob. */
const LITERAL = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * Steps of every job in one workflow, in file order.
 *
 * A hand-rolled scanner rather than a YAML parse because the repo root has no YAML dependency and
 * this check must not acquire one to run in the `node` job. It keys on the two things it needs and
 * nothing else: a step begins at a `- ` item nested under a `steps:` key, and ends where the next
 * one begins. Block scalars (`run: |`) come along as raw text, which is all the matching wants.
 *
 * @param {string} source
 * @returns {{ name: string, if: string | null, text: string }[]}
 */
function stepsOf(source) {
  const lines = source.split(/\r?\n/);
  /** @type {{ name: string, if: string | null, text: string }[]} */
  const steps = [];
  let inSteps = false;
  /** Indent of the `- ` marker of a step, so a `- ` inside a step's own body is not a new step. */
  let stepIndent = -1;
  /** @type {string[] | null} */
  let current = null;

  const flush = () => {
    if (current === null) return;
    const text = current.join("\n");
    const name = /^\s*-?\s*name:\s*(.+?)\s*$/m.exec(text)?.[1] ?? "(unnamed step)";
    // `if:` at the step's own level. A trailing comment is not part of the condition.
    const condition = /^\s*-?\s*if:\s*(.+?)\s*$/m.exec(text)?.[1]?.replace(/\s+#.*$/, "") ?? null;
    steps.push({ name: name.replace(/^["']|["']$/g, ""), if: condition, text });
    current = null;
  };

  for (const line of lines) {
    if (/^\s*#/.test(line) || line.trim() === "") {
      if (current !== null) current.push(line);
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const stepsKey = /^(\s*)steps:\s*$/.exec(line);
    if (stepsKey !== null) {
      flush();
      inSteps = true;
      stepIndent = -1;
      continue;
    }
    if (!inSteps) continue;

    const item = /^(\s*)- /.exec(line);
    if (item !== null && (stepIndent === -1 || indent === stepIndent)) {
      flush();
      stepIndent = indent;
      current = [line];
      continue;
    }
    // A dedent past the step marker ends the `steps:` block (the next job, or a top-level key).
    if (stepIndent !== -1 && indent < stepIndent && line.trim() !== "") {
      flush();
      inSteps = false;
      continue;
    }
    if (current !== null) current.push(line);
  }
  flush();
  return steps;
}

/**
 * A step's text with whole-line comments dropped and line continuations joined.
 *
 * The comment strip is not tidiness, it is the same defect `check-test-env-gates.mjs` documents in
 * its own header: that check once accepted a **comment** mentioning `NAME=1` as proof a workflow
 * set it. The steps in `services-image.yml` carry long prose blocks that name these containers and
 * quote the `docker run` that failed, so without this a comment saying the containers *used to* be
 * removed would satisfy {@link removesAll}, and a comment quoting a `docker run --name` would
 * invent a container that no step starts. Neither line executes, so neither may count.
 *
 * A whole-line `#` is a comment in YAML and in shell alike, so dropping those is exact. Trailing
 * comments are left in place here and stripped only by {@link removesAll}, where cutting too much
 * can only make the check refuse to believe in a removal - never invent one.
 *
 * Continuations are joined because `docker run -d --name cadre-api --network host \` keeps the name
 * on the command's first line today, and a reflow that moved it to the next one must not turn a
 * checked container into an invisible one.
 *
 * @param {string} text
 */
function executable(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join("\n")
    .replace(/\\\r?\n\s*/g, " ");
}

/**
 * Container names a step starts, and the `--name` values it could not resolve to a literal.
 *
 * @param {string} text
 */
function startedBy(text) {
  /** @type {string[]} */
  const names = [];
  /** @type {string[]} */
  const unresolved = [];
  for (const line of executable(text).split(/\r?\n/)) {
    if (!/\bdocker\s+(?:run|create)\b/.test(line)) continue;
    for (const match of line.matchAll(RUN_NAME)) {
      const value = match[1] ?? match[2] ?? match[3] ?? "";
      if (LITERAL.test(value)) names.push(value);
      else unresolved.push(value);
    }
  }
  return { names, unresolved };
}

/** Whether a step removes every one of `names` with `docker rm`. */
function removesAll(text, names) {
  const joined = executable(text)
    .split(/\r?\n/)
    .map((line) => line.replace(/\s#.*$/, ""))
    .join("\n");
  if (!/\bdocker\s+rm\b/.test(joined)) return false;
  // The names may be listed on the `docker rm` line, or driven by a `for name in ...` loop above
  // it. Both really do remove them, so the whole step's text is the haystack.
  return names.every((name) => new RegExp(`(?<![A-Za-z0-9_.-])${name}(?![A-Za-z0-9_.-])`).test(joined));
}

const files = readdirSync(WORKFLOWS, { withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
  .map((entry) => join(WORKFLOWS, entry.name))
  .sort();

/** @type {string[]} */
const problems = [];
if (files.length === 0) problems.push("no workflow files were found - .github/workflows moved");

let workflowsWithContainers = 0;
let containersChecked = 0;

for (const file of files) {
  const where = relative(ROOT, file).replaceAll("\\", "/");
  const steps = stepsOf(readFileSync(file, "utf8"));
  if (steps.length === 0) {
    problems.push(`${where}: no steps were parsed - the scanner in this script has stopped matching`);
    continue;
  }

  const started = steps.map((step) => startedBy(step.text));
  for (const [index, found] of started.entries()) {
    for (const value of found.unresolved) {
      problems.push(
        `${where}: step "${steps[index]?.name}" starts a container named \`${value}\`, which this ` +
          `check cannot resolve to a literal name.\n` +
          `    It therefore cannot prove the container is removed. Use a literal name, or remove ` +
          `the container in a step this script can see.`,
      );
    }
  }

  const names = [...new Set(started.flatMap((found) => found.names))].sort();
  if (names.length === 0) continue;
  workflowsWithContainers += 1;
  containersChecked += names.length;

  const startIndexes = started.flatMap((found, index) => (found.names.length > 0 ? [index] : []));
  const first = Math.min(...startIndexes);
  const last = Math.max(...startIndexes);
  const list = names.join(", ");

  const preflight = steps.findIndex((step, index) => index < first && removesAll(step.text, names));
  if (preflight === -1) {
    problems.push(
      `${where}: starts ${list} by name and no step before "${steps[first]?.name}" removes them.\n` +
        `    On a persistent self-hosted runner the first run's containers meet the second run and it ` +
        `dies with "The container name is already in use". A teardown at the end of the job does not ` +
        `fix a machine that is already in that state, and is skipped outright when a run is cancelled ` +
        `or its runner dies.`,
    );
  }

  const teardowns = steps.flatMap((step, index) =>
    index > last && removesAll(step.text, names) ? [{ step, index }] : [],
  );
  // `if: always()` and `if: ${{ always() }}` are the same condition; both are spelled in the wild.
  const unconditional = teardowns.find(
    ({ step }) => step.if !== null && /^(?:\$\{\{\s*always\(\)\s*\}\}|always\(\))$/.test(step.if),
  );
  if (unconditional === undefined) {
    const near = teardowns.map(({ step }) => `"${step.name}" (if: ${step.if ?? "none"})`).join(", ");
    problems.push(
      `${where}: starts ${list} by name and no step after "${steps[last]?.name}" removes them with ` +
        `\`if: always()\`.\n` +
        `    Without the condition the cleanup is skipped on exactly the runs that leave containers ` +
        `behind - the failing ones.${near === "" ? "" : `\n    Steps that do remove them: ${near}.`}`,
    );
  } else {
    const logsAfter = steps.flatMap((step, index) =>
      index > unconditional.index && /\bdocker\s+logs\b/.test(step.text) ? [step.name] : [],
    );
    if (logsAfter.length > 0) {
      problems.push(
        `${where}: "${unconditional.step.name}" removes ${list} before ${logsAfter
          .map((name) => `"${name}"`)
          .join(", ")} reads their logs.\n` +
          `    The removal has to come last, or a failing run reports "No such container" instead of ` +
          `the output that explains the failure.`,
      );
    }
  }
}

if (problems.length > 0) {
  console.error(`fixed-name containers in workflows, ${problems.length} problem(s):\n`);
  for (const problem of problems) console.error(`  - ${problem}\n`);
  process.exit(1);
}

console.log(
  `workflow containers: ${containersChecked} fixed-name container(s) across ${workflowsWithContainers} ` +
    `of ${files.length} workflow(s), each removed before the first \`docker run\` and again by an ` +
    `\`if: always()\` step after the last one.`,
);
console.log(
  "Out of scope, by design: runner-managed `services:` containers, containers started without " +
    "`--name`, host-port collisions, and names a lexical scan cannot resolve. See this file's header.",
);
