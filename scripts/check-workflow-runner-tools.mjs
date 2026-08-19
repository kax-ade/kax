#!/usr/bin/env node
/**
 * No job that runs on the **self-hosted** fleet may invoke a command line tool that only
 * GitHub's **hosted** runner images provide — or this fails.
 *
 * # The failure mode it exists to end
 *
 * `base-freshness.yml` answered "has the base branch moved underneath this PR?" with four
 * `gh api` calls. `gh` is preinstalled on `ubuntu-latest`; it is not installed on this org's
 * self-hosted runners. #298 changed one line — `runs-on: ubuntu-latest` to
 * `runs-on: [self-hosted, Linux, X64, build]` — and the job died on its next run and every run
 * after it:
 *
 *     /home/runner/actions-runner/_work/_temp/....sh: line 37: gh: command not found
 *     ##[error]Could not resolve the base branch `main` to a commit.
 *
 * 29 of the following 30 runs failed that way, for a day. A gate that fails every pull request
 * is indistinguishable from no gate at all, only noisier, so the check produced no signal in
 * either direction while it looked like it was working.
 *
 * This is the same defect as the one `check-workflow-container-hygiene.mjs` guards, in a
 * different resource: a workflow written against a guarantee of the hosted image, silently
 * revoked by a one-word `runs-on` diff. That diff cannot be reviewed for this without knowing
 * every binary every `run:` block in the file reaches for, which is why it is a mechanism here
 * rather than another round of care.
 *
 * # What goes on the list, and what does not
 *
 * Only a tool **measured absent** on this fleet, with the evidence recorded beside it. That bar
 * is deliberately high: a guess would fail the build for a tool that is in fact installed, and a
 * check that cries wolf gets deleted. `jq`, `curl` and `docker` are all *also* hosted-image
 * conveniences and all three are **not** listed, because runs on this fleet prove they are
 * there — the very log above shows `jq` succeeding under `set -e` twenty-one lines before `gh`
 * was not found, and `services-image.yml` passes while driving `docker` and `curl` throughout.
 *
 * # Exactly what it checks, and exactly what it does not
 *
 * Per job. A job is self-hosted when its `runs-on` names `self-hosted`; only those are scanned,
 * because a hosted job may legitimately use any of these (`vendor-drift.yml` runs on
 * `windows-latest` and files issues with `gh`). Within such a job, only the text of `run:`
 * blocks is read — a tool named in a step `name:`, an `env:` value or a YAML comment is not an
 * invocation.
 *
 * Matching is at **command position**: the first word of a fragment, after shell separators
 * (`; & | ( ) { } newline backtick`), leading keywords (`if`, `then`, `while`, ...), `VAR=value`
 * assignments and wrappers (`sudo`, `env`, `xargs`, `time`, ...) are stripped, and a path is
 * reduced to its basename so `/usr/bin/gh` counts. `echo "install gh first"` does not, and nor
 * does `actions/github-script`.
 *
 * **Comments are stripped before matching, both whole-line and trailing**, and that is not
 * tidiness. `check-test-env-gates.mjs` documents the same defect in its own header: it once
 * accepted a *comment* mentioning `NAME=1` as proof a workflow set it, so deleting the step and
 * leaving the prose behind still passed. The file this check exists for now carries a comment
 * inside a `run:` block that says the word `gh` on purpose — if the strip ever regresses, this
 * script fails on the repository's own workflows rather than waiting for someone to notice.
 *
 * **Not checked, deliberately:**
 *
 *   - **Tools a hosted image lacks too.** This is not a general "is this binary installed"
 *     check; it needs a runner to answer that.
 *   - **`uses:` actions and their transitive tools.** An action that shells out to `gh` inside
 *     its own implementation is invisible here.
 *   - **Anything a lexical scan cannot see** — a tool behind a variable, a `$(...)` that expands
 *     to a name, or a script in the repository that the workflow merely calls.
 *   - **Other hosted-runner assumptions** — leaked processes and ports, writes outside the
 *     workspace, global installs. Those are real (see #318) and are a different mechanism.
 *
 * So the claim is: *no self-hosted job invokes a tool this repository has measured to be absent
 * from the self-hosted fleet.* It is **not**: *every self-hosted job will find every tool it
 * needs.*
 *
 * Run it: `pnpm check:workflow-runner-tools`, or the `node` job's step of the same name.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");

/**
 * Tools GitHub's hosted images preinstall that this fleet has been **measured** not to have.
 * Add an entry only with the run that proved it, and remove one the moment the fleet gains the
 * tool — a stale entry here is a build failure for no reason.
 */
const HOSTED_ONLY = [
  {
    tool: "gh",
    measured:
      "run 32230486365 (2026-08-19), `stale base (rebase gate)`: `gh: command not found` on " +
      "`[self-hosted, Linux, X64, build]`, and 28 more runs like it after #298",
    instead:
      "`actions/github-script` — it runs in the Node the runner already ships to execute " +
      "JavaScript actions and authenticates with the same `github.token`",
  },
];

/** A `runs-on` value naming `self-hosted`, in any of the spellings YAML allows for a list. */
const SELF_HOSTED = /(?:^|[^\w-])self-hosted(?:[^\w-]|$)/;
/** An expression this scanner cannot resolve to a literal set of labels. */
const UNRESOLVED = /\$\{\{/;

/** Shell words that precede a command without being one. */
const NOT_THE_COMMAND = new Set([
  "!",
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "done",
  "fi",
  "case",
  "esac",
  "in",
  "sudo",
  "env",
  "command",
  "exec",
  "builtin",
  "nohup",
  "time",
  "xargs",
  "then;",
]);

/**
 * Every job in one workflow: its name, its `runs-on` value, and the text of its `run:` blocks.
 *
 * A hand-rolled scanner rather than a YAML parse, for the same reason its sibling gives: the
 * repository root has no YAML dependency and this check must not acquire one to run in the
 * `node` job. It keys on three things — `jobs:` at column 0 opens the job map, a key at the
 * first indent inside it begins a job, and a `run:` key opens a scalar whose body is every
 * following line indented past it.
 *
 * @param {string} source
 * @returns {{ name: string, runsOn: string, runs: string[] }[]}
 */
function jobsOf(source) {
  const lines = source.split(/\r?\n/);
  /** @type {{ name: string, runsOn: string, runs: string[] }[]} */
  const jobs = [];
  let inJobs = false;
  /** Indent of a job key, fixed by the first one seen. */
  let jobIndent = -1;
  /** @type {{ name: string, runsOn: string, runs: string[] } | null} */
  let current = null;

  const indentOf = (line) => line.length - line.trimStart().length;
  const blank = (line) => line.trim() === "" || /^\s*#/.test(line);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (blank(line)) continue;
    const indent = indentOf(line);

    if (!inJobs) {
      if (/^jobs:\s*$/.test(line)) inJobs = true;
      continue;
    }
    // A top-level key after `jobs:` ends the job map.
    if (indent === 0) break;

    const key = /^(\s+)([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
    if (key !== null && (jobIndent === -1 || indent === jobIndent) && key[3] === "") {
      // Only a bare `name:` at the job indent starts a job; anything with a value is a job's
      // own key at a deeper level, and this branch is guarded to the job indent anyway.
      if (jobIndent === -1) jobIndent = indent;
      current = { name: key[2], runsOn: "", runs: [] };
      jobs.push(current);
      continue;
    }
    if (current === null) continue;

    const runsOn = /^\s+runs-on:\s*(.*)$/.exec(line);
    if (runsOn !== null && current.runsOn === "") {
      /** @type {string[]} */
      const parts = [runsOn[1].replace(/\s+#.*$/, "").trim()];
      // A block sequence: `runs-on:` then `- self-hosted` on the lines below it.
      while (parts[0] === "" && index + 1 < lines.length) {
        const next = lines[index + 1] ?? "";
        if (!blank(next) && indentOf(next) <= indent) break;
        if (!blank(next)) parts.push(next.trim());
        index += 1;
      }
      current.runsOn = parts.join(" ").trim();
      continue;
    }

    const run = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(line);
    if (run === null) continue;
    // The column of `run` itself: body lines of its scalar are indented past that.
    const keyColumn = line.indexOf("run:");
    const head = run[2].replace(/\s+#.*$/, "").trim();
    const folded = /^>[-+]?$/.test(head);
    if (!/^[|>][-+]?$/.test(head)) {
      current.runs.push(head);
      continue;
    }
    /** @type {string[]} */
    const body = [];
    while (index + 1 < lines.length) {
      const next = lines[index + 1] ?? "";
      if (next.trim() !== "" && indentOf(next) <= keyColumn) break;
      body.push(next);
      index += 1;
    }
    current.runs.push(folded ? body.map((entry) => entry.trim()).join(" ") : body.join("\n"));
  }

  return jobs;
}

/**
 * A `run:` body as a shell would see it: no comments, no line continuations.
 *
 * Both comment forms go, and the trailing one matters as much as the whole-line one — without
 * it, `deploy # or fall back to | gh api` puts a command position inside prose.
 *
 * @param {string} text
 */
function shell(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => line.replace(/\s#.*$/, ""))
    .join("\n")
    .replace(/\\\r?\n\s*/g, " ");
}

/**
 * The commands a `run:` body invokes, as basenames, in command position only.
 *
 * @param {string} text
 * @returns {Set<string>}
 */
function commandsIn(text) {
  /** @type {Set<string>} */
  const found = new Set();
  for (const fragment of shell(text).split(/[\n;&|(){}`]/)) {
    let words = fragment.trim().split(/\s+/).filter(Boolean);
    while (words.length > 0) {
      const word = words[0];
      if (NOT_THE_COMMAND.has(word) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        words = words.slice(1);
        continue;
      }
      break;
    }
    const word = words[0];
    if (word === undefined) continue;
    const bare = word.replace(/^\\/, "").replace(/^["']|["']$/g, "");
    if (bare === "") continue;
    found.add(bare.slice(bare.lastIndexOf("/") + 1));
  }
  return found;
}

const files = readdirSync(WORKFLOWS, { withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
  .map((entry) => join(WORKFLOWS, entry.name))
  .sort();

/** @type {string[]} */
const problems = [];
if (files.length === 0) problems.push("no workflow files were found - .github/workflows moved");

let selfHostedJobs = 0;
let runBlocks = 0;

for (const file of files) {
  const where = relative(ROOT, file).replaceAll("\\", "/");
  const jobs = jobsOf(readFileSync(file, "utf8"));
  if (jobs.length === 0) {
    problems.push(`${where}: no jobs were parsed - the scanner in this script has stopped matching`);
    continue;
  }

  for (const job of jobs) {
    if (job.runsOn === "") {
      problems.push(
        `${where}: job \`${job.name}\` has no \`runs-on\` this script could find.\n` +
          `    It therefore cannot tell whether the job runs on the self-hosted fleet, so it ` +
          `cannot prove anything about the tools the job uses.`,
      );
      continue;
    }
    if (UNRESOLVED.test(job.runsOn)) {
      problems.push(
        `${where}: job \`${job.name}\` selects its runner with an expression ` +
          `(\`runs-on: ${job.runsOn}\`).\n` +
          `    This check cannot resolve that to a set of labels, so it cannot prove the job ` +
          `is not self-hosted. Use literal labels, or extend this script to evaluate the ` +
          `matrix.`,
      );
      continue;
    }
    if (!SELF_HOSTED.test(job.runsOn)) continue;

    selfHostedJobs += 1;
    for (const body of job.runs) {
      runBlocks += 1;
      const commands = commandsIn(body);
      for (const entry of HOSTED_ONLY) {
        if (!commands.has(entry.tool)) continue;
        problems.push(
          `${where}: job \`${job.name}\` runs on \`${job.runsOn}\` and invokes \`${entry.tool}\`, ` +
            `which is not installed on that fleet.\n` +
            `    Measured: ${entry.measured}.\n` +
            `    Use ${entry.instead}. Installing the tool on the runner is the repository ` +
            `owner's infrastructure, not something a pull request can change, and would leave ` +
            `the workflow just as fragile.`,
        );
      }
    }
  }
}

// A check that finds nothing to check passes for free, which is this script's own version of the
// bug it exists to catch. Every Linux job in this repository is on the self-hosted fleet and every
// one of them runs shell; if either count reaches zero it is either a real change - in which case
// delete this script and its `pnpm` entry - or the scanner above has quietly stopped matching,
// which is the case worth shouting about.
if (problems.length === 0 && (selfHostedJobs === 0 || runBlocks === 0)) {
  problems.push(
    `nothing was scanned (${selfHostedJobs} self-hosted job(s), ${runBlocks} \`run:\` block(s)), ` +
      `so this check proved nothing.\n` +
      "    Either the scanner has stopped matching `runs-on:` / `run:`, or no job runs shell on\n" +
      "    the self-hosted fleet any more - in which case delete this script and\n" +
      "    `check:workflow-runner-tools`.",
  );
}

if (problems.length > 0) {
  console.error(`hosted-only tools in self-hosted jobs, ${problems.length} problem(s):\n`);
  for (const problem of problems) console.error(`  - ${problem}\n`);
  process.exit(1);
}

console.log(
  `workflow runner tools: ${runBlocks} \`run:\` block(s) across ${selfHostedJobs} self-hosted ` +
    `job(s) in ${files.length} workflow(s), none of which invokes ` +
    `${HOSTED_ONLY.map((entry) => `\`${entry.tool}\``).join(", ")}.`,
);
console.log(
  "Out of scope, by design: hosted jobs, tools inside `uses:` actions, tools a lexical scan " +
    "cannot resolve, and every hosted-runner assumption that is not a missing binary. See the header.",
);
