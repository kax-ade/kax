#!/usr/bin/env node
/**
 * No workflow step claims a resource the whole **machine** shares — a path under `/tmp`, or the
 * port the e2e scenarios server binds — without scoping it to the run that claims it. Or this
 * fails.
 *
 * # The failure mode it exists to end
 *
 * The third and fourth instalments of one defect. `runs-on: ubuntu-latest` gives a workflow a
 * machine that is destroyed after the job, so anything it leaves behind — a container, a file in
 * `/tmp`, a server still holding a port — dies with it. #298 changed that one line to
 * `[self-hosted, Linux, X64, build]`, which is persistent, and every workflow written against the
 * old guarantee became latently broken in whichever resource it happened to use.
 *
 * Two siblings already guard two of those resources: `check-workflow-container-hygiene.mjs` for
 * fixed-name containers (#320, after `services-image.yml` failed on every run for a day) and
 * `check-workflow-runner-tools.mjs` for hosted-image binaries (#323, after `base-freshness.yml`
 * failed 29 of its next 30 runs). This one covers the two the first of those explicitly listed as
 * out of its scope:
 *
 *   - **Leaked processes and their ports (#318).** `packages/client/playwright.config.ts` starts
 *     vite with `--strictPort`, and `reuseExistingServer` is off under CI, so the e2e job must be
 *     able to *bind* its port. A vite that outlives its job — cancelled run, dead runner, step
 *     timeout — wedges every later e2e run on that machine, exactly as a stranded `cadre-api`
 *     container wedged `services-image.yml`. `ci.yml` even carried a comment asserting the
 *     collision "cannot happen here", written under `ubuntu-latest` and silently falsified by
 *     #298.
 *   - **Absolute `/tmp` paths (#322).** `services-image.yml` wrote its health documents and the
 *     JWKS it bind-mounts into `cadre-relay` to fixed `/tmp` paths. `/tmp` is not emptied between
 *     jobs on a persistent machine, so a document a step fails to write is answered by the one
 *     the *previous* run left at the same path — and a stale JWKS gives a relay a key set that
 *     does not match its API, which reads as a signing bug in the product. `$RUNNER_TEMP` is
 *     per-job and is what the rest of the repository uses.
 *
 * Both are one-word-`runs-on`-diff defects: invisible in review unless the reviewer holds every
 * path and every port in the file in their head. So they are checked rather than remembered.
 *
 * # Exactly what it checks, and exactly what it does not
 *
 * **Rule 1 — no shared temp path.** No step's *executable* text names an absolute path under
 * `/tmp` or `/var/tmp`. Scanned in every job of every workflow rather than only the self-hosted
 * ones: `$RUNNER_TEMP` is correct on a hosted runner too, so the rule costs a hosted job nothing,
 * and asking "is this job on the persistent fleet?" is a question this repository has already got
 * wrong once by asking it the *unsafe* way round.
 *
 * **Rule 2 — the scenarios server is scoped and reaped.** For each job that runs the Playwright
 * e2e suite, three structural facts, mirroring what the container guard requires of a container:
 *
 *   1. **A per-run port.** A step before it writes `CADRE_E2E_PORT` into `$GITHUB_ENV` from a
 *      value that is *computed* — a literal there would be one fixed port again, which is the bug.
 *      A bare `$var` counts only where the same step assigns it, so a single-quoted
 *      `'CADRE_E2E_PORT=$fixed'` — a literal wearing a `$` — does not pass.
 *   2. **A pre-flight reap**, before it, that kills processes scoped to `$RUNNER_WORKSPACE`. This
 *      is the half that recovers a machine already holding a leaked server; a teardown added today
 *      does nothing about a vite that has been listening since yesterday, and `if: always()` never
 *      runs at all when the runner itself dies.
 *   3. **A teardown after it**, carrying `if: always()`, that kills matched on `CADRE_E2E_PORT`.
 *      Matching on the port is what keeps the kill off whatever else a shared machine is
 *      listening with; the workflow narrows it further with a cwd check this script does not
 *      require.
 *
 * **Rule 3 — no sparse checkout on the persistent fleet.** No job that can land on a runner
 *   that outlives it gives `actions/checkout` a `sparse-checkout:` input. The checkout is machine
 *   state too: every workflow of this repository on one runner shares one working copy
 *   (`_work/gear-cadre/gear-cadre`), and in non-cone mode the action sets `core.sparseCheckout`
 *   in that copy's `.git/config`. The next job's ordinary checkout runs `git sparse-checkout
 *   disable` and then unsets `extensions.worktreeConfig` — which drops the very `false` that
 *   `disable` wrote and exposes the `true` beneath it again. So every later checkout on that
 *   runner is sparse too, whatever it asked for. `ci-verdict.yml` did this once on 2026-09-25:
 *   its job on `fuji-runner-01` at 06:07:49Z was followed by every job that runner took failing
 *   within seconds — `could not find Cargo.toml`, `go.mod does not exist`, `No pnpm version is
 *   specified` — across CI, the audits and the service images, on `main` and on every PR.
 *
 *   Banning the input on `main` is not enough on its own, because a pull request's edited
 *   workflow runs *before* any check can refuse it and can poison a runner all the same. So the
 *   rule has a second half, the equivalent of rule 2's pre-flight reap: every job off a hosted
 *   image that runs `actions/checkout` first runs `git config --file .git/config --unset-all
 *   core.sparseCheckout` in `${{ github.workspace }}`, which lets that checkout's own
 *   `sparse-checkout disable` repopulate the tree. `--file` rather than `git -C`, because before
 *   the checkout there may be no repository there and `git -C` would search the parents.
 *
 *   A job is exempt only when every label its `runs-on` names is a GitHub-hosted image, or it is
 *   a `${{ matrix.<key> }}` whose every `<key>:` in that job is written on its line and names
 *   only hosted images; any other expression is scanned, the safe way round, as in
 *   `check-workflow-runner-tools.mjs`. A hand-written `git sparse-checkout` in a `run:` block is
 *   not recognised; nothing does that today. The input is matched as a key anywhere in the job,
 *   not only under `actions/checkout`, which over-reports in the direction a guard should.
 *
 * Rule 2 reads a step's **`run:` body only** — not its `name:`, `env:` or `with:`. A step *called*
 * "Run playwright test" is not a step that runs it, and an `env:` value containing the word `kill`
 * is not cleanup. `kill` counts only in **command position**: `echo kill "$pid"` is prose.
 *
 * **Comments are stripped before every match, whole-line and trailing.** That is not tidiness, it
 * is the defect `check-test-env-gates.mjs` records in its own header — that check once accepted a
 * *comment* mentioning `NAME=1` as proof a workflow set it, so deleting the step and leaving the
 * prose behind still passed. Both files this script guards now carry comments that name `/tmp`,
 * `CADRE_E2E_PORT` and `kill` on purpose, so a regression in the strip fails this script on the
 * repository's own workflows instead of waiting to be noticed. **Folded scalars (`run: >`) are
 * joined** before matching for the same class of reason: a probe workflow once hid two of three
 * `docker run`s from the container guard purely by being folded across lines.
 *
 * **Not checked, deliberately:**
 *
 *   - **Fixed host ports in general.** `services-image.yml` binds 8788, 8790 and 8080 with
 *     `--network host`, and whether that is safe depends on the fleet's shape rather than on any
 *     file here: one runner agent per machine makes it safe, two agents on one machine would not.
 *     Re-measured on 2026-08-20 — five agents, five distinct `Machine name`s — and recorded in the
 *     pre-flight comment of that workflow. A lexical check cannot see any of that.
 *   - **Servers a step starts in the background.** `foo &` and `nohup` leak exactly as vite does;
 *     recognising "this command is a server" is not something a scanner can do. Rule 2 knows one
 *     shape — the Playwright suite this repository actually runs — and says so rather than
 *     implying it covers the class.
 *   - **Paths a lexical scan cannot see**: a path in a variable, or in a script the workflow calls.
 *   - **Everything the siblings own**: containers, and tools the fleet does not have.
 *
 * And two places it knowingly over-approximates, because a guard should fail in that direction:
 *
 *   - **A `/tmp` that belongs to a *container* is reported too** — `docker exec … cat /tmp/x`, or
 *     a mount destination like `-v "$RUNNER_TEMP/x:/tmp/x"`. That path is the container's own and
 *     is shared with nothing, but telling the two apart needs to know which side of a `:` or which
 *     process a word belongs to. No such case exists in this repository today; when one does, the
 *     answer is a narrow exemption argued in the diff rather than a looser regex.
 *   - **Rule 2 checks structure, not behaviour.** It can tell that a step before the suite runs
 *     `kill` against something scoped to `$RUNNER_WORKSPACE`; it cannot tell that the kill selects
 *     the right processes, and an author determined to satisfy it with a step that reaps nothing
 *     can. That is true of every lexical guard here — the target is the ordinary regression, where
 *     a step is deleted, renamed, or reduced to the comment describing it.
 *
 * So the claim is: *no step names a shared temp path, the one long-lived server this
 * repository's CI starts has a per-run port with cleanup on both sides, and no job off a hosted
 * image checks out sparsely.* It is **not**: *no
 * workflow in this repository can leave state on a runner*, and it is not *the cleanup works*.
 *
 * Run it: `pnpm check:workflow-shared-state`, or the `node` job's step of the same name.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");

/**
 * An absolute path under a directory every job on the machine shares.
 *
 * `tmp` must end the component - `(?![\w.-])` - or `/tmpfile` and `/temporary` would be reported
 * as shared paths, which is a check that cries wolf and then gets deleted.
 */
const SHARED_TEMP = /(?<![\w$/.-])\/(?:var\/)?tmp(?![\w.-])(?:\/[\w.${}/-]*)?/;
/** The e2e suite, in either spelling a workflow could invoke it with. */
const E2E_SUITE = /\btest:e2e\b|\bplaywright\s+test\b/;
/** `CADRE_E2E_PORT=<value>` on its way into `$GITHUB_ENV`. */
const PORT_EXPORT = /CADRE_E2E_PORT=([^\s"']*)[^\n]*>>\s*"?\$(?:\{)?GITHUB_ENV/;
/** `kill`, `pkill`, and their `/bin/` spellings, as the first word of a command. */
const KILL_WORD = /^(?:\/\S*\/)?p?kill$/;
/** Shell words that precede a command without being one, and `VAR=value` prefixes. */
const NOT_A_COMMAND = /^(?:!|if|then|elif|else|while|until|do|done|case|esac|in|\{|\}|sudo|env|command|exec|nohup|time|timeout|xargs)$|^[A-Za-z_]\w*=/;

/**
 * Steps of every job in one workflow, tagged with the job they belong to.
 *
 * The same hand-rolled scanner its sibling `check-workflow-container-hygiene.mjs` carries, and
 * deliberately its own copy rather than a shared import: these guards are meant to be independent,
 * so a change made to one file's parsing cannot quietly move another file's verdict, and each can
 * be read start to finish without leaving it. A YAML dependency is out for the reason the siblings
 * give — the repository root has none, and this check runs in the `node` job.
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
    const marker = /^(\s*)-(\s+)/.exec(first);
    const keyIndent = marker === null ? -1 : marker[1].length + 1 + marker[2].length;
    /** A step's own key, at its own column only - `if:` under `env:` is a different key. */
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
 * Everything before an unquoted `#` that opens a comment.
 *
 * The quote tracking is `check-workflow-runner-tools.mjs`'s, and it is here for the reason that
 * script gives: a naive strip loses the real command in `echo "see # below"; kill -9 "$pid"`, and
 * a rule that silently stops seeing half a line is a rule that passes for the wrong reason.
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
 * A step's text as a shell would see it: comments gone, folded scalars joined, continuations
 * joined.
 *
 * A whole-line `#` is a comment in YAML and in shell alike. A trailing `#` opens one only outside
 * quotes, and both are stripped *after* the fold so a comment cannot swallow the line a folded
 * block was joined onto.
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
  return out
    .join("\n")
    .replace(/\\\r?\n\s*/g, " ")
    .split(/\r?\n/)
    .map((line) => withoutComment(line))
    .join("\n");
}

/**
 * The shell a step actually runs: the body of its `run:` key and nothing else.
 *
 * Rule 2 asks what a step *does*, so it must not read what a step is *called*. Matching the whole
 * step let a step named "Run playwright test" count as running the suite and an `env:` value
 * mentioning `kill` count as cleanup - the guard would then be satisfied by naming, which is trap
 * #1 (a step deleted and described) wearing a different hat. Rule 1 deliberately keeps the whole
 * step: a `/tmp` path is just as shared when it arrives through `env:` or `with:`.
 *
 * @param {string} text
 * @returns {string}
 */
function runBody(text) {
  const lines = executable(text).split(/\r?\n/);
  /** @type {string[]} */
  const out = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const run = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(line);
    if (run === null) continue;
    const column = line.indexOf("run:");
    const head = run[2].trim();
    if (!/^[|>][-+]?$/.test(head)) {
      out.push(head);
      continue;
    }
    while (index + 1 < lines.length) {
      const next = lines[index + 1] ?? "";
      if (next.trim() !== "" && next.length - next.trimStart().length <= column) break;
      out.push(next);
      index += 1;
    }
  }
  return out.join("\n");
}

/**
 * Whether a shell body invokes `kill` **as a command** rather than merely containing the word.
 *
 * `echo kill` is not cleanup. Fragments are split on the separators a shell splits on, leading
 * keywords, wrappers and `VAR=value` prefixes are dropped, and only the word that lands in command
 * position counts.
 *
 * @param {string} body
 */
function kills(body) {
  for (const fragment of body.split(/[\n;&|()`]/)) {
    const words = fragment.trim().split(/\s+/).filter(Boolean);
    for (const word of words) {
      const bare = word.replace(/^["']+|["']+$/g, "");
      if (NOT_A_COMMAND.test(bare)) continue;
      if (KILL_WORD.test(bare)) return true;
      break;
    }
  }
  return false;
}

/** A label naming one of GitHub's hosted images, which is destroyed after its job. */
const HOSTED_IMAGE = /^(?:ubuntu|windows|macos)-/;
/**
 * `actions/checkout`'s input as a key, quoted or not, whatever follows it. Not scoped to the
 * checkout step: the same key under another action, or at the start of a line in a shell block,
 * is reported too, which is the direction a guard should be wrong in.
 */
const SPARSE_INPUT = /^\s*(?:-\s+)?["']?sparse-checkout["']?\s*:/;
/** A step that checks this repository out. */
const CHECKOUT = /^\s*(?:-\s+)?uses:\s*["']?actions\/checkout@/;
/**
 * The recovery each such job runs before it: see rule 3 in this file's header. `git` must be in
 * command position - after `run:`, `then`, a separator or the start of a line - so `echo git
 * config ...` is prose, not recovery.
 */
const SPARSE_HEAL =
  /(?:^\s*|\brun:\s*|\bthen\s+|[;&|(]\s*)git\s+config\s+--file\s+\.git\/config\s+--unset-all\s+core\.sparseCheckout\b/;

/**
 * Every job in one workflow: its key, its `runs-on` value, and its lines with comments removed.
 *
 * Rule 3 needs the job a step sits in *and* where that job runs, which `stepsOf` does not track.
 * The shape is `check-workflow-runner-tools.mjs`'s `jobsOf` - `jobs:` at column 0 opens the map,
 * a bare key at its first indent begins a job - kept as this file's own copy for the reason
 * `stepsOf` gives. Comments are removed *before* any structural match: `build: # linux` is still
 * a job key, and missing it would fold that job into the one above it, hosted exemption and all.
 *
 * @param {string} source
 * @returns {{ name: string, runsOn: string, lines: string[] }[]}
 */
function jobsOf(source) {
  /** @type {{ name: string, runsOn: string, lines: string[] }[]} */
  const jobs = [];
  let inJobs = false;
  let jobIndent = -1;
  /** @type {{ name: string, runsOn: string, lines: string[] } | null} */
  let current = null;
  const lines = source.split(/\r?\n/).map((line) => withoutComment(line).replace(/\s+$/, ""));
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "") continue;
    const indent = line.length - line.trimStart().length;
    if (!inJobs) {
      if (/^["']?jobs["']?:$/.test(line)) inJobs = true;
      continue;
    }
    if (indent === 0) break;
    const key = /^(\s+)["']?([A-Za-z0-9_.-]+)["']?:$/.exec(line);
    if (key !== null && (jobIndent === -1 || indent === jobIndent)) {
      if (jobIndent === -1) jobIndent = indent;
      current = { name: key[2] ?? "", runsOn: "", lines: [] };
      jobs.push(current);
      continue;
    }
    if (current === null) continue;
    current.lines.push(line);
    const runsOn = /^\s+["']?runs-on["']?:\s*(.*)$/.exec(line);
    if (runsOn !== null && current.runsOn === "") {
      const parts = [(runsOn[1] ?? "").trim()];
      // A block sequence, or a `group:`/`labels:` mapping, written under the key.
      while (parts[0] === "" && index + 1 < lines.length) {
        const next = lines[index + 1] ?? "";
        if (next.trim() !== "" && next.length - next.trimStart().length <= indent) break;
        if (next.trim() !== "") parts.push(next.trim());
        index += 1;
      }
      current.runsOn = parts.join(" ").trim();
    }
  }
  return jobs;
}

/** The labels a `runs-on` value (or a matrix value) names: `[a, b]`, `- a`, or a bare `a`. */
function labelsOf(value) {
  return value
    .replace(/[[\]]/g, " ")
    .split(/[\s,]+/)
    .map((label) => label.replace(/^-\s*/, "").replace(/^["']|["']$/g, ""))
    .filter((label) => label !== "" && label !== "-");
}

/**
 * Whether a job only ever runs on a GitHub-hosted image: every label it names is one. An
 * expression counts only as `${{ matrix.<key> }}`, and only when every `<key>:` the job spells out
 * is written on its own line and names nothing but hosted images; `${{ inputs.runner ||
 * 'ubuntu-latest' }}`, or a matrix value written as a block under its key, is not resolved here
 * and so is scanned.
 *
 * @param {{ runsOn: string, lines: string[] }} job
 */
function hosted(job) {
  const every = (labels) => labels.length > 0 && labels.every((label) => HOSTED_IMAGE.test(label));
  if (!job.runsOn.includes("${{")) return every(labelsOf(job.runsOn));
  const matrix = /^["']?\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}["']?$/.exec(job.runsOn);
  if (matrix === null) return false;
  const entry = new RegExp(`^\\s*(?:-\\s+)?["']?${matrix[1]}["']?:\\s*(.*)$`);
  /** @type {string[]} */
  const labels = [];
  for (const line of job.lines) {
    const value = entry.exec(line)?.[1];
    if (value === undefined) continue;
    if (value.trim() === "") return false;
    labels.push(...labelsOf(value));
  }
  return every(labels);
}

const files = readdirSync(WORKFLOWS, { withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
  .map((entry) => join(WORKFLOWS, entry.name))
  .sort();

/** @type {string[]} */
const problems = [];
if (files.length === 0) problems.push("no workflow files were found - .github/workflows moved");

let stepsScanned = 0;
let jobsScanned = 0;
let checkoutJobs = 0;
let suiteSteps = 0;

for (const file of files) {
  const where = relative(ROOT, file).replaceAll("\\", "/");
  const all = stepsOf(readFileSync(file, "utf8"));
  if (all.length === 0) {
    problems.push(`${where}: no steps were parsed - the scanner in this script has stopped matching`);
    continue;
  }
  stepsScanned += all.length;

  // Rule 3: nothing off a hosted image checks out sparsely, and each such checkout is preceded
  // by the step that undoes one an earlier job left behind.
  for (const job of jobsOf(readFileSync(file, "utf8"))) {
    if (hosted(job)) continue;
    jobsScanned += 1;
    if (job.lines.some((line) => SPARSE_INPUT.test(line))) {
      problems.push(
        `${where}: job \`${job.name}\` runs on \`${job.runsOn || "(no runs-on found)"}\` and gives ` +
          `\`actions/checkout\` a \`sparse-checkout\` input.\n` +
          `    That runner keeps one working copy for every workflow of this repository, and the ` +
          `sparse setting outlives the job: the next checkout's \`sparse-checkout disable\` is ` +
          `undone when it unsets \`extensions.worktreeConfig\`, so every later job on that runner ` +
          `gets a tree missing whatever this one left out (\`fuji-runner-01\`, 2026-09-25). Check ` +
          `out the whole tree; at \`fetch-depth: 1\` it costs seconds.`,
      );
    }
    const checkout = job.lines.findIndex((line) => CHECKOUT.test(line));
    if (checkout === -1) continue;
    checkoutJobs += 1;
    if (!job.lines.slice(0, checkout).some((line) => SPARSE_HEAL.test(line))) {
      problems.push(
        `${where}: job \`${job.name}\` runs on \`${job.runsOn || "(no runs-on found)"}\` and checks ` +
          `out without first undoing a sparse checkout an earlier job left in the workspace.\n` +
          `    Add the \`ci.yml\` step before it: \`git config --file .git/config --unset-all ` +
          `core.sparseCheckout\`, in \`working-directory: \${{ github.workspace }}\`. A pull ` +
          `request's own edited workflow runs before any check can refuse it, so a runner can be ` +
          `poisoned whatever this file says, and every job that checks out is the one that might ` +
          `land there next.`,
      );
    }
  }

  // Rule 1: nothing names a path the whole machine shares.
  for (const step of all) {
    for (const line of executable(step.text).split(/\r?\n/)) {
      const match = SHARED_TEMP.exec(line);
      if (match === null) continue;
      problems.push(
        `${where}: step "${step.name}" names \`${match[0]}\`, a path every job on this machine ` +
          `shares.\n` +
          `    Since #298 the runner is not destroyed between jobs, so the file outlives the run ` +
          `that wrote it and two runs that ever do land together overwrite each other - which for ` +
          `a JWKS bind-mounted into a service means one run's relay verifying another run's keys. ` +
          `Use \`"$RUNNER_TEMP/..."\`, which the runner empties for every job.`,
      );
    }
  }

  // Rule 2: the scenarios server has a per-run port and cleanup on both sides.
  for (const job of [...new Set(all.map((step) => step.job))]) {
    const steps = all.filter((step) => step.job === job);
    const suite = steps.flatMap((step, index) => (E2E_SUITE.test(runBody(step.text)) ? [index] : []));
    if (suite.length === 0) continue;
    suiteSteps += suite.length;
    const first = Math.min(...suite);
    const last = Math.max(...suite);

    /**
     * A value counts as computed when it is not a literal *and* the step works something out.
     * `$port` qualifies only where the same body assigns `port=`, which is what stops a
     * single-quoted `'CADRE_E2E_PORT=$fixed'` - a literal wearing a `$` - from passing. Anything
     * more elaborate than a bare variable (an arithmetic expansion, a command substitution) is
     * taken at face value; recognising *which* arithmetic yields a per-run port is not a job for a
     * scanner, and this check's claim is only that the port is not one constant for every run.
     */
    const computed = (value, body) => {
      if (!value.includes("$")) return false;
      const variable = /^\$\{?(\w+)\}?$/.exec(value);
      if (variable === null) return true;
      return new RegExp(`(?:^|[\\s;&|(])${variable[1]}=`, "m").test(body);
    };

    const exported = steps.flatMap((step, index) => {
      if (index >= first) return [];
      const body = runBody(step.text);
      const match = PORT_EXPORT.exec(body);
      return match === null ? [] : [{ step, value: match[1] ?? "", body }];
    });
    if (exported.length === 0) {
      problems.push(
        `${where}: "${steps[first]?.name}" runs the e2e suite and no step before it writes ` +
          `\`CADRE_E2E_PORT\` to \`$GITHUB_ENV\`.\n` +
          `    Without it \`playwright.config.ts\` falls back to 3100 for every run on the fleet, ` +
          `and \`--strictPort\` turns one leaked server into a permanent failure for that machine.`,
      );
    } else if (!exported.some(({ value, body }) => computed(value, body))) {
      problems.push(
        `${where}: "${exported[0]?.step.name}" exports \`CADRE_E2E_PORT=${exported[0]?.value}\`, ` +
          `which is a constant for every run on this machine as far as this check can tell.\n` +
          `    One fixed port is the bug in a new spelling. Compute it - from \`GITHUB_RUN_ID\` in ` +
          `that same step, and probe that nothing holds it.`,
      );
    }

    const reaper = steps.findIndex((step, index) => {
      if (index >= first) return false;
      const body = runBody(step.text);
      return kills(body) && body.includes("RUNNER_WORKSPACE");
    });
    if (reaper === -1) {
      problems.push(
        `${where}: "${steps[first]?.name}" runs the e2e suite and no step before it reaps servers ` +
          `left under \`$RUNNER_WORKSPACE\` by an earlier job.\n` +
          `    That is the half which recovers a machine already holding a leaked vite; cleanup at ` +
          `the end of the job does nothing about one that has been listening since yesterday, and ` +
          `\`if: always()\` does not run when the runner itself dies. Scoping the kill to this ` +
          `agent's own workspace is what keeps it off a concurrent job's and a human's processes.`,
      );
    }

    const teardown = steps.find((step, index) => {
      if (index <= last) return false;
      const body = runBody(step.text);
      return kills(body) && body.includes("CADRE_E2E_PORT");
    });
    if (teardown === undefined) {
      problems.push(
        `${where}: "${steps[last]?.name}" runs the e2e suite and no step after it kills the server ` +
          `on \`$CADRE_E2E_PORT\`.\n` +
          `    Playwright reaps its own web server on a normal exit; this is for the exits that are ` +
          `not normal, which are the ones that leak.`,
      );
    } else if (!/^(?:\$\{\{\s*always\(\)\s*\}\}|always\(\))$/.test(teardown.if ?? "")) {
      problems.push(
        `${where}: "${teardown.name}" kills this run's scenarios server but carries ` +
          `\`if: ${teardown.if ?? "none"}\`.\n` +
          `    Without \`always()\` the cleanup is skipped on exactly the runs that leak - the ` +
          `failed and the cancelled ones.`,
      );
    }
  }
}

// A check that finds nothing to check passes for free, which is this script's own version of the
// bug it exists to catch. `ci.yml` runs the Playwright suite in one job; if that count reaches zero
// it is either a real change - in which case rule 2 and its `pnpm` entry want revisiting - or the
// scanner has quietly stopped matching, which is the case worth shouting about.
if (problems.length === 0 && (stepsScanned === 0 || suiteSteps === 0 || jobsScanned === 0 || checkoutJobs === 0)) {
  problems.push(
    `nothing was scanned (${stepsScanned} step(s), ${suiteSteps} e2e-suite step(s), ` +
      `${jobsScanned} job(s) off a hosted image, ${checkoutJobs} of them checking out), so this ` +
      `check proved nothing.\n` +
      "    Either the scanner has stopped matching `steps:` / `run:`, or the e2e suite is no\n" +
      "    longer run from a workflow - in which case delete rule 2 and say so here.",
  );
}

// Deduplicated: one step can name the same shared path on several lines, and three copies of one
// sentence is three chances to skim past it.
const reported = [...new Set(problems)];
if (reported.length > 0) {
  console.error(`shared machine state in workflows, ${reported.length} problem(s):\n`);
  for (const problem of reported) console.error(`  - ${problem}\n`);
  process.exit(1);
}

console.log(
  `workflow shared state: ${stepsScanned} step(s) in ${files.length} workflow(s) name no path ` +
    `under /tmp, and the ${suiteSteps} step(s) that run the e2e suite each take a computed ` +
    `\`CADRE_E2E_PORT\`, reap \`$RUNNER_WORKSPACE\` servers first, and kill that port's server ` +
    `under \`if: always()\`; none of the ${jobsScanned} job(s) off a hosted image checks out ` +
    `sparsely, and the ${checkoutJobs} that check out each undo a sparse checkout first.`,
);
console.log(
  "Out of scope, by design: fixed host ports (a fleet property, not a file one), background " +
    "servers a scanner cannot recognise, paths behind variables, and everything the container and " +
    "runner-tool guards own. See the header.",
);
