#!/usr/bin/env node
/**
 * No job that can land on the **self-hosted** fleet may invoke a command line tool that only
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
 * # Which jobs are scanned
 *
 * The question is asked the safe way round: a job is **hosted** only when its `runs-on` names a
 * GitHub-hosted image (`ubuntu-*`, `windows-*`, `macos-*`), and **everything else is scanned**.
 * Asking it the other way — "does it say `self-hosted`?" — misses a job that reaches the same
 * machines through their other labels, and that word is not required in a `runs-on`:
 * `[Linux, X64, build]` selects this fleet perfectly well, as would a runner group or a YAML
 * alias. Under this polarity an unrecognised runner is scanned rather than skipped, which is the
 * direction a guard should fail in.
 *
 * A job with no `runs-on` because it *calls a reusable workflow* (`jobs.<id>.uses`) is skipped:
 * it runs no shell of its own, and the workflow it calls is checked on its own account when it
 * lives in this repository.
 *
 * # Rule 2: a job that invokes `node` must set it up
 *
 * The second rule this file carries, and the one that would have caught `atif-harbor`, the job
 * added by #1322. It ran `node scripts/check-atif-harbor.mjs` and declared nothing, which passed
 * wherever `node` happened to be on the machine's `PATH` and died with `node: command not found`
 * (exit 127) on the agent that had none — **the same job, in the same run, passing on one agent
 * and failing on another** (run 38963117644). A job that is red or green by luck of scheduling is
 * worse than one that is always red, which is why this is a rule rather than an entry in the
 * missing-binary list: `node` *is* installed on part of the fleet, so that list's bar ("measured
 * absent") cannot describe it.
 *
 * The fix it demands is `actions/setup-node`, not "whatever `node` the machine has": the pin is
 * the point, and `engines.node` and CONTRIBUTING.md both declare the floor as Node >= 22.
 *
 * Only a `node` at **command position** counts, so `echo node`, a comment, a step `name:` and an
 * `env:` value are not invocations. A job whose steps include `actions/setup-node@...` is
 * satisfied — the same action at any pinned SHA or tag, since what this rule fixes is that Node is
 * set up at all.
 *
 * # Exactly what it checks, and exactly what it does not
 *
 * Within a scanned job, only the text of `run:` blocks is read — a tool named in a step `name:`,
 * an `env:` value or a YAML comment is not an invocation.
 *
 * Matching is at **command position**, and the scan is quote-aware and heredoc-aware:
 * separators (`; & | ( ) { }`, newline, backtick) split commands only outside quotes, a `#`
 * opens a comment only outside quotes, and the body of a `<<EOF` heredoc is data rather than
 * script. Leading keywords (`if`, `then`, `while`, ...) and `VAR=value` assignments are
 * stripped, and a path is reduced to its basename so `/usr/bin/gh` counts. So
 * `echo "install gh first"` does not match, and neither does `actions/github-script`.
 *
 * One deliberate over-approximation: after a wrapper whose argument is itself a command
 * (`sudo`, `bash -c`, `timeout`, `xargs`, `env`, ...) *every* remaining word is checked, not
 * only the first. `sudo -u runner gh api` and `bash -c 'gh api'` are invocations no first-word
 * rule can see, and the alternative is a per-wrapper table of which options take an argument.
 * The cost is that `sudo apt-get install gh` is flagged too — which, given the header above, is
 * the right answer anyway.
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
 * So the claim is: *no job that might run on the self-hosted fleet invokes a tool this
 * repository has measured to be absent from it.* It is **not**: *every self-hosted job will find
 * every tool it needs.*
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

/** A label naming one of GitHub's hosted images. Anything else is scanned. */
const HOSTED_IMAGE = /^(?:ubuntu|windows|macos)-/;

/** Shell words that precede a command without being one. */
const KEYWORDS = new Set([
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
  "{",
  "}",
]);

/** Wrappers whose argument is itself a command. See the note on over-approximation above. */
const WRAPPERS = new Set([
  "sudo",
  "env",
  "command",
  "exec",
  "builtin",
  "nohup",
  "time",
  "timeout",
  "xargs",
  "nice",
  "ionice",
  "stdbuf",
  "setsid",
  "bash",
  "sh",
  "dash",
  "ksh",
  "zsh",
]);

/** `/usr/bin/gh` and `"gh"` are both `gh`. */
function basename(word) {
  const bare = word.replace(/^\\/, "").replace(/^["']+|["']+$/g, "");
  return bare.slice(bare.lastIndexOf("/") + 1);
}

/**
 * Everything before an unquoted `#` that opens a comment.
 *
 * The quote tracking is what stops `printf '%s\n' ' # note'; gh api ...` losing its real
 * invocation to a `#` the shell never treats as a comment.
 *
 * @param {string} line
 */
function withoutComment(line) {
  /** @type {string | null} */
  let quote = null;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quote !== null) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === "\\") {
      index += 1;
      continue;
    }
    if (character === "#" && (index === 0 || /\s/.test(line[index - 1] ?? " "))) {
      return line.slice(0, index);
    }
  }
  return line;
}

/**
 * A `run:` body as a shell would see it: comments gone, heredoc bodies gone, continuations
 * joined.
 *
 * Heredoc bodies are dropped rather than scanned because their content is data. Without that,
 * `cat <<'EOF'` / `gh api ...` / `EOF` — an ordinary way to write a note into a file — would
 * fail this check for a command nothing runs.
 *
 * @param {string} text
 */
function shell(text) {
  /** @type {string[]} */
  const out = [];
  /** @type {string | null} */
  let terminator = null;
  let indented = false;
  for (const line of text.split(/\r?\n/)) {
    if (terminator !== null) {
      const candidate = indented ? line.trim() : line.replace(/\s+$/, "");
      if (candidate === terminator) terminator = null;
      continue;
    }
    if (/^\s*#/.test(line)) continue;
    const code = withoutComment(line);
    const heredoc = /<<([-~]?)\s*(?:"([^"]*)"|'([^']*)'|\\?([A-Za-z_]\w*))/.exec(code);
    if (heredoc !== null) {
      indented = heredoc[1] !== "";
      terminator = heredoc[2] ?? heredoc[3] ?? heredoc[4] ?? null;
    }
    out.push(code);
  }
  return out.join("\n").replace(/\\\r?\n\s*/g, " ");
}

/**
 * A shell body split into command fragments, with quotes consumed.
 *
 * Splitting only outside quotes is what keeps `echo "documentation; gh api is unavailable"` a
 * single fragment whose command is `echo`; consuming the quotes is what lets `bash -c 'gh api'`
 * resolve to the words `bash`, `-c`, `gh`, `api`.
 *
 * @param {string} text
 * @returns {string[][]}
 */
function fragments(text) {
  /** @type {string[][]} */
  const out = [];
  let buffer = "";
  /** @type {string | null} */
  let quote = null;
  const flush = () => {
    const words = buffer.trim().split(/\s+/).filter(Boolean);
    if (words.length > 0) out.push(words);
    buffer = "";
  };
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? "";
    if (quote !== null) {
      if (character === quote) quote = null;
      else buffer += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if ("\n;&|(){}`".includes(character)) {
      flush();
      continue;
    }
    buffer += character;
  }
  flush();
  return out;
}

/**
 * The commands a `run:` body invokes.
 *
 * @param {string} text
 * @returns {Set<string>}
 */
function commandsIn(text) {
  /** @type {Set<string>} */
  const found = new Set();
  for (const words of fragments(shell(text))) {
    let index = 0;
    let wrapped = false;
    while (index < words.length) {
      const word = words[index] ?? "";
      if (KEYWORDS.has(word) || /^[A-Za-z_]\w*=/.test(word)) {
        index += 1;
        continue;
      }
      if (WRAPPERS.has(basename(word))) {
        found.add(basename(word));
        wrapped = true;
        index += 1;
        continue;
      }
      break;
    }
    if (wrapped) {
      for (const word of words.slice(index)) found.add(basename(word));
      continue;
    }
    const word = words[index];
    if (word !== undefined && basename(word) !== "") found.add(basename(word));
  }
  return found;
}

/**
 * Every job in one workflow: its name, its `runs-on` value, whether it merely calls a reusable
 * workflow, and the text of its `run:` blocks.
 *
 * A hand-rolled scanner rather than a YAML parse, for the same reason its sibling gives: the
 * repository root has no YAML dependency and this check must not acquire one to run in the
 * `node` job. It keys on three things — `jobs:` at column 0 opens the job map, a key at the
 * first indent inside it begins a job, and a `run:` key opens a scalar whose body is every
 * following line indented past it. It also notes each job's `uses:` steps, for the `node`
 * rule below.
 *
 * @param {string} source
 * @returns {{ name: string, runsOn: string, callsWorkflow: boolean, runs: { body: string, line: number }[], uses: { action: string, line: number }[] }[]}
 */
function jobsOf(source) {
  const lines = source.split(/\r?\n/);
  /** @type {{ name: string, runsOn: string, callsWorkflow: boolean, runs: { body: string, line: number }[], uses: { action: string, line: number }[] }[]} */
  const jobs = [];
  let inJobs = false;
  /** Indent of a job key, fixed by the first one seen. */
  let jobIndent = -1;
  /** @type {{ name: string, runsOn: string, callsWorkflow: boolean, runs: { body: string, line: number }[], uses: { action: string, line: number }[] } | null} */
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
      if (jobIndent === -1) jobIndent = indent;
      current = { name: key[2], runsOn: "", callsWorkflow: false, runs: [], uses: [] };
      jobs.push(current);
      continue;
    }
    if (current === null) continue;

    // Every `uses:` deeper than a job key, for the `node` rule: the tool-setup actions are steps.
    // The reusable-workflow call immediately below is a job key and is not one of them. A step
    // spells it `- uses:`; a job key does not. The action is unquoted here, because a quoted
    // scalar is legal YAML and must compare equal to an unquoted one (`uses: 'actions/x@ref'`).
    const stepUses = /^\s+(?:-\s+)?uses:\s*(.+)$/.exec(line);
    if (stepUses !== null) {
      current.uses.push({
        action: withoutComment(stepUses[1]).trim().replace(/^["']|["']$/g, ""),
        line: index,
      });
    }

    // A job's own keys sit one level in from the job key. `uses:` there is a reusable-workflow
    // call, which is a different thing from a step's `uses:` further in.
    if (indent === jobIndent + 2 && /^\s+uses:\s*\S/.test(line)) {
      current.callsWorkflow = true;
      continue;
    }

    const runsOn = /^\s+runs-on:\s*(.*)$/.exec(line);
    if (runsOn !== null && current.runsOn === "") {
      /** @type {string[]} */
      const parts = [withoutComment(runsOn[1]).trim()];
      // A block sequence, or a `group:`/`labels:` mapping written under the key rather than
      // beside it. Read on until the indentation returns to the key's own level.
      while (parts[0] === "" && index + 1 < lines.length) {
        const next = lines[index + 1] ?? "";
        if (next.trim() !== "" && indentOf(next) <= indent) break;
        if (!blank(next)) parts.push(withoutComment(next).trim());
        index += 1;
      }
      current.runsOn = parts.join(" ").trim();
      continue;
    }

    const run = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(line);
    if (run === null) continue;
    // The column of `run` itself: body lines of its scalar are indented past that.
    const keyColumn = line.indexOf("run:");
    const head = withoutComment(run[2]).trim();
    if (!/^[|>][-+]?$/.test(head)) {
      current.runs.push({ body: head, line: index });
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
    if (head.startsWith("|")) {
      current.runs.push({ body: body.join("\n"), line: index });
      continue;
    }
    // A folded scalar joins each *paragraph* with spaces and keeps the blank line between two
    // paragraphs as a newline. Folding those away as well would hide `echo a` / blank /
    // `gh api`, where the shell really is given two commands.
    current.runs.push({
      body: body
        .join("\n")
        .split(/\n\s*\n/)
        .map((paragraph) =>
          paragraph
            .split(/\r?\n/)
            .map((entry) => entry.trim())
            .join(" "),
        )
        .join("\n"),
      line: index,
    });
  }

  return jobs;
}

/**
 * The line of the first `run:` body that invokes the `node` binary, if any.
 *
 * The **line**, not a boolean: `node` before its `actions/setup-node` step is still the failure
 * this rule exists to prevent, so the caller compares positions rather than presence.
 */
function firstNodeRun(runs) {
  return runs
    .filter((run) => commandsIn(run.body).has("node"))
    .map((run) => run.line)
    .sort((a, b) => a - b)[0];
}

/** The labels a `runs-on` value names, whatever spelling it is written in. */
function labelsOf(runsOn) {
  return runsOn
    .replace(/[[\]]/g, " ")
    .split(/[\s,]+/)
    .map((label) => label.replace(/^-\s*/, "").replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

const files = readdirSync(WORKFLOWS, { withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
  .map((entry) => join(WORKFLOWS, entry.name))
  .sort();

/** @type {string[]} */
const problems = [];
if (files.length === 0) problems.push("no workflow files were found - .github/workflows moved");

let scannedJobs = 0;
let runBlocks = 0;

for (const file of files) {
  const where = relative(ROOT, file).replaceAll("\\", "/");
  const jobs = jobsOf(readFileSync(file, "utf8"));
  if (jobs.length === 0) {
    problems.push(`${where}: no jobs were parsed - the scanner in this script has stopped matching`);
    continue;
  }

  for (const job of jobs) {
    // A job that calls a reusable workflow has no `runs-on` of its own and runs no shell here.
    if (job.callsWorkflow && job.runsOn === "") continue;
    if (job.runsOn === "") {
      problems.push(
        `${where}: job \`${job.name}\` has no \`runs-on\` this script could find, and does not ` +
          `call a reusable workflow either.\n` +
          `    It therefore cannot tell which fleet the job lands on, so it cannot prove ` +
          `anything about the tools the job uses.`,
      );
      continue;
    }
    // Hosted only when it says so. Anything unrecognised - a bare label set, a runner group, a
    // YAML alias, an expression - is scanned, because a guard should over-approximate.
    if (labelsOf(job.runsOn).some((label) => HOSTED_IMAGE.test(label))) continue;

    scannedJobs += 1;
    // Rule 2: a job that invokes `node` must set it up. `node` is the one case the missing-binary
    // list above cannot cover, because it *is* present on some of the fleet and absent on the rest
    // — so the same job passes or dies depending on which agent picks it up, which is worse than
    // failing every time. Measured: run 38963117644 job `ATIF ...`, `node: command not found`
    // (exit 127) on one agent, the identical job passing on another in the same run.
    //
    // A job that does not invoke `node` in a `run:` block is left alone: `npm`/`pnpm` inside a
    // `run:` that the job's own setup provides, or a `node` mention in a comment or a step name,
    // is not an invocation. `actions/setup-node` is the only fix worth accepting, because the
    // pin is the point — a job on whatever `node` the machine happens to have is the defect.
    const firstNode = firstNodeRun(job.runs);
    const setup = job.uses
      .filter((use) => use.action.startsWith("actions/setup-node@"))
      .map((use) => use.line)
      .sort((a, b) => a - b)[0];
    if (firstNode !== undefined && (setup === undefined || setup > firstNode)) {
      problems.push(
        `${where}: job \`${job.name}\` runs on \`${job.runsOn}\`, invokes \`node\` in a \`run:\` ` +
          `block, and never sets Node up.\n` +
          `    Measured: run 38963117644, job "ATIF (Harbor's validator accepts what we write)" — ` +
          `\`node: command not found\` (exit 127) on one agent of the fleet, the same job passing ` +
          `on another.\n` +
          `    Add \`actions/setup-node\` with \`node-version: '22'\` (the floor \`engines.node\` ` +
          `and CONTRIBUTING.md declare), like every other job here that runs Node.`,
      );
    }
    for (const { body } of job.runs) {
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
if (problems.length === 0 && (scannedJobs === 0 || runBlocks === 0)) {
  problems.push(
    `nothing was scanned (${scannedJobs} job(s) off a hosted image, ${runBlocks} \`run:\` ` +
      `block(s)), so this check proved nothing.\n` +
      "    Either the scanner has stopped matching `runs-on:` / `run:`, or every job now runs on\n" +
      "    a GitHub-hosted image - in which case delete this script and\n" +
      "    `check:workflow-runner-tools`.",
  );
}

if (problems.length > 0) {
  console.error(`hosted-only tools on the self-hosted fleet, ${problems.length} problem(s):\n`);
  for (const problem of problems) console.error(`  - ${problem}\n`);
  process.exit(1);
}

console.log(
  `workflow runner tools: ${runBlocks} \`run:\` block(s) across ${scannedJobs} job(s) not on a ` +
    `GitHub-hosted image, in ${files.length} workflow(s), none of which invokes ` +
    `${HOSTED_ONLY.map((entry) => `\`${entry.tool}\``).join(", ")}.`,
);
console.log(
  "Out of scope, by design: jobs on hosted images, tools inside `uses:` actions, tools a lexical " +
    "scan cannot resolve, and every hosted-runner assumption that is not a missing binary. " +
    "See the header.",
);
