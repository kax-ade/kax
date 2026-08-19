#!/usr/bin/env node
/**
 * Every container a workflow job starts by **fixed name** is removed before that job starts it
 * *and* after that job finishes with it — or this fails.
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
 * **Per job**, not per file. For every job it collects the container names started by
 * `docker run ... --name <n>` and requires, for each name:
 *
 *   1. **Pre-flight.** A step *before* the first step that starts anything removes every one of
 *      them. This is the half that recovers a machine already holding leftovers; a teardown added
 *      today does nothing about a container sitting on a runner from yesterday.
 *   2. **Teardown.** A step *after* the last step that starts one removes every one of them, and
 *      carries `if: always()`. Without the condition it is skipped on exactly the runs that leave
 *      containers behind — the failing ones.
 *   3. **Log order.** That teardown comes after every step that runs `docker logs`, so removal
 *      cannot eat the output that explains a failure.
 *
 * The job scope is load-bearing rather than tidy. Jobs run on different machines, and often at the
 * same time, so one job's cleanup is no cleanup at all for another job's container. Flattening a
 * file's steps let job A supply the pre-flight, job B start the container and job C remove it, and
 * reported that as compliant.
 *
 * **Not checked, deliberately:**
 *
 *   - **Runner-managed `services:` containers.** The runner names those itself
 *     (`8ec3083f..._postgres17alpine_4e86cb`), labels them, and removes them in its own post-job
 *     hook. They are not a `docker run` and they are not this script's business.
 *
 *     That is true of the *name* only, and #341 found the other half: the hook does not run when
 *     the runner dies, so a service that published a **fixed host port** strands it against the
 *     next job on that machine. `check-workflow-machine-scope.mjs` owns that rule.
 *   - **Containers started without `--name`.** Docker assigns a random name, so they cannot
 *     collide; they still leak, but they leak invisibly rather than wedging the next run, and
 *     catching that needs a docker daemon rather than a parser.
 *   - **Host ports.** `--network host` means these containers also hold 8788/8790/8080, which is
 *     the reason renaming per-run would not have been a fix. Proving no two workflows want the same
 *     port needs the fleet's shape (how many runner agents per machine), which is not in this repo.
 *   - **Leaked *processes*.** A web server or daemon a job starts and does not reap survives on a
 *     persistent runner exactly as a container does. That is the same bug in a different resource
 *     and this script cannot see it.
 *   - **Anything a lexical scan cannot see.** A name in a shell variable, a matrix expansion, or a
 *     `docker run` inside a script this file does not read. Names that do not resolve to a literal
 *     are **reported**, not skipped, so this narrows rather than lies.
 *
 * So the claim is: *a job cannot start a fixed-name container without removing it on both sides.*
 * It is **not**: *no workflow in this repository can leave state on a runner.*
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
/** `docker run`, `docker create`, and their `docker container ...` spellings. */
const DOCKER_START = /\bdocker\s+(?:container\s+)?(?:run|create)\b/;
const DOCKER_RM = /\bdocker\s+(?:container\s+)?rm\b/;

/**
 * Steps of every job in one workflow, tagged with the job they belong to.
 *
 * A hand-rolled scanner rather than a YAML parse because the repo root has no YAML dependency and
 * this check must not acquire one to run in the `node` job. It keys on the few things it needs: a
 * `steps:` key opens a job's step list, a `- ` item at a consistent indent begins a step, and the
 * step's own mapping keys sit one level in from that marker.
 *
 * @param {string} source
 * @returns {{ job: number, name: string, if: string | null, text: string }[]}
 */
function stepsOf(source) {
  const lines = source.split(/\r?\n/);
  /** @type {{ job: number, name: string, if: string | null, text: string }[]} */
  const steps = [];
  let inSteps = false;
  /** Indent of the `- ` marker of a step, so a `- ` inside a step's own body is not a new step. */
  let stepIndent = -1;
  /** One per `steps:` key encountered, which is one per job. */
  let job = -1;
  /** @type {string[] | null} */
  let current = null;

  const flush = () => {
    if (current === null) return;
    const text = current.join("\n");
    const first = current[0] ?? "";
    // `- ` then the first key: every other key of this step's mapping aligns with that column.
    const marker = /^(\s*)-(\s+)/.exec(first);
    const keyIndent = marker === null ? -1 : marker[1].length + 1 + marker[2].length;
    /**
     * A step's own key, at its own column only. `if:` nested inside `env:` or `with:` is a
     * different key with a different meaning, and reading it as the step's condition would accept
     * a step that is actually left on the default `success()`.
     */
    const key = (want) => {
      if (keyIndent < 0) return null;
      const onFirst = new RegExp(`^\\s*-\\s+${want}:[ \\t]*(.*?)\\s*$`).exec(first);
      if (onFirst !== null) return onFirst[1] ?? null;
      const later = new RegExp(`^[ ]{${keyIndent}}${want}:[ \\t]*(.*?)\\s*$`, "m").exec(text);
      return later?.[1] ?? null;
    };
    const name = key("name") ?? key("uses") ?? "(unnamed step)";
    const condition = key("if");
    steps.push({
      job,
      name: name.replace(/^["']|["']$/g, ""),
      // A trailing comment is not part of the condition.
      if: condition === null ? null : condition.replace(/\s+#.*$/, "").trim(),
      text,
    });
    current = null;
  };

  for (const line of lines) {
    if (/^\s*#/.test(line) || line.trim() === "") {
      if (current !== null) current.push(line);
      continue;
    }
    const indent = line.length - line.trimStart().length;

    // A `steps:` key sits *outside* the step list it opens, so it is always shallower than the
    // step markers. Requiring that stops a literal `steps:` line inside a `run: |` block - which
    // is indented deeper than the step - from resetting the parser mid-step.
    if (/^\s*steps:\s*$/.test(line) && (stepIndent === -1 || indent < stepIndent)) {
      flush();
      inSteps = true;
      stepIndent = -1;
      job += 1;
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
    if (stepIndent !== -1 && indent < stepIndent) {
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
 * A step's text as a shell would see it: no comments, no line continuations, folded scalars joined.
 *
 * The comment strip is not tidiness, it is the defect `check-test-env-gates.mjs` documents in its
 * own header — that check once accepted a **comment** mentioning `NAME=1` as proof a workflow set
 * it. The steps in `services-image.yml` carry long prose blocks that name these containers and
 * quote the `docker run` that failed, so without this a comment saying the containers *used to* be
 * removed would satisfy {@link removesAll}. A whole-line `#` is a comment in YAML and in shell
 * alike, so dropping those is exact.
 *
 * A folded scalar (`run: >`) is one command spread over several lines: YAML joins them with spaces
 * before the shell ever sees it. Joining here too is what stops
 * `run: >`/`docker run`/`--name cadre-web` from reading as three unrelated lines and hiding a
 * container that really is started. Literal scalars (`run: |`) keep their newlines, as the shell
 * does.
 *
 * @param {string} text
 */
function executable(text) {
  const lines = text.split(/\r?\n/).filter((line) => !/^\s*#/.test(line));
  /** @type {string[]} */
  const out = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const folded = /^(\s*)[\w.-]+:\s*>[-+]?\s*$/.exec(line);
    if (folded === null) {
      out.push(line);
      continue;
    }
    const owner = folded[1].length;
    /** @type {string[]} */
    const parts = [];
    while (index + 1 < lines.length) {
      const next = lines[index + 1] ?? "";
      const deeper = next.trim() === "" || next.length - next.trimStart().length > owner;
      if (!deeper) break;
      parts.push(next.trim());
      index += 1;
    }
    out.push(`${" ".repeat(owner)}${parts.join(" ")}`);
  }
  return out.join("\n").replace(/\\\r?\n\s*/g, " ");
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
    if (!DOCKER_START.test(line)) continue;
    for (const match of line.matchAll(RUN_NAME)) {
      const value = match[1] ?? match[2] ?? match[3] ?? "";
      if (LITERAL.test(value)) names.push(value);
      else unresolved.push(value);
    }
  }
  return { names, unresolved };
}

/**
 * Whether a step removes every one of `names` with `docker rm`.
 *
 * A name counts only where it is **passed to** a removal: on the `docker rm` line itself, or in the
 * word list of a `for name in ...` loop, which is how the pre-flight step drives the same three
 * names through one body. Anywhere else in the step does not count — matching the whole step text
 * meant `echo "cadre-relay cadre-web"` beside a `docker rm -f cadre-api` read as removing all
 * three.
 */
function removesAll(text, names) {
  const lines = executable(text)
    .split(/\r?\n/)
    .map((line) => line.replace(/\s#.*$/, ""));
  if (!lines.some((line) => DOCKER_RM.test(line))) return false;
  const removing = lines.filter((line) => DOCKER_RM.test(line) || /\bfor\s+\w+\s+in\s/.test(line));
  return names.every((name) =>
    removing.some((line) => new RegExp(`(?<![A-Za-z0-9_.-])${name}(?![A-Za-z0-9_.-])`).test(line)),
  );
}

/** `if: always()` and `if: ${{ always() }}` are the same condition; both are spelled in the wild. */
function isUnconditional(condition) {
  return condition !== null && /^(?:\$\{\{\s*always\(\)\s*\}\}|always\(\))$/.test(condition);
}

const files = readdirSync(WORKFLOWS, { withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
  .map((entry) => join(WORKFLOWS, entry.name))
  .sort();

/** @type {string[]} */
const problems = [];
if (files.length === 0) problems.push("no workflow files were found - .github/workflows moved");

let jobsWithContainers = 0;
let containersChecked = 0;

for (const file of files) {
  const where = relative(ROOT, file).replaceAll("\\", "/");
  const all = stepsOf(readFileSync(file, "utf8"));
  if (all.length === 0) {
    problems.push(`${where}: no steps were parsed - the scanner in this script has stopped matching`);
    continue;
  }

  for (const job of [...new Set(all.map((step) => step.job))]) {
    const steps = all.filter((step) => step.job === job);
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
    jobsWithContainers += 1;
    containersChecked += names.length;

    const startIndexes = started.flatMap((found, index) => (found.names.length > 0 ? [index] : []));
    const first = Math.min(...startIndexes);
    const last = Math.max(...startIndexes);
    const list = names.join(", ");

    const preflight = steps.findIndex((step, index) => index < first && removesAll(step.text, names));
    if (preflight === -1) {
      problems.push(
        `${where}: starts ${list} by name and no step before "${steps[first]?.name}" removes them.\n` +
          `    On a persistent self-hosted runner the first run's containers meet the second run and ` +
          `it dies with "The container name is already in use". A teardown at the end of the job does ` +
          `not fix a machine that is already in that state, and is skipped outright when a run is ` +
          `cancelled or its runner dies.`,
      );
    }

    const teardowns = steps.flatMap((step, index) =>
      index > last && removesAll(step.text, names) ? [{ step, index }] : [],
    );
    const unconditional = teardowns.find(({ step }) => isUnconditional(step.if));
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
        index > unconditional.index && /\bdocker\s+(?:container\s+)?logs\b/.test(executable(step.text))
          ? [step.name]
          : [],
      );
      if (logsAfter.length > 0) {
        problems.push(
          `${where}: "${unconditional.step.name}" removes ${list} before ${logsAfter
            .map((name) => `"${name}"`)
            .join(", ")} reads their logs.\n` +
            `    The removal has to come last, or a failing run reports "No such container" instead ` +
            `of the output that explains the failure.`,
        );
      }
    }
  }
}

// A check that finds nothing to check passes for free, which is this script's own version of the
// bug it exists to catch. `services-image.yml` starts three containers by name; if that count ever
// reaches zero it is either a real change - in which case delete this script and its `pnpm` entry -
// or the scanner above has quietly stopped matching, which is the case worth shouting about.
if (problems.length === 0 && containersChecked === 0) {
  problems.push(
    "no fixed-name containers were found in any workflow, so this check proved nothing.\n" +
      "    Either the scanner has stopped matching `docker run --name`, or the last such container\n" +
      "    is genuinely gone - in which case delete this script and `check:workflow-containers`.",
  );
}

if (problems.length > 0) {
  console.error(`fixed-name containers in workflows, ${problems.length} problem(s):\n`);
  for (const problem of problems) console.error(`  - ${problem}\n`);
  process.exit(1);
}

console.log(
  `workflow containers: ${containersChecked} fixed-name container(s) across ${jobsWithContainers} ` +
    `job(s) in ${files.length} workflow(s), each removed by its own job before the first ` +
    `\`docker run\` and again by an \`if: always()\` step after the last one.`,
);
console.log(
  "Out of scope, by design: runner-managed `services:` containers, containers started without " +
    "`--name`, host ports, leaked processes, and names a lexical scan cannot resolve. See the header.",
);
