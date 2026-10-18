#!/usr/bin/env node
/**
 * No workflow claims a **fixed host port** for a service container, no step installs a Python
 * package into the **machine's** interpreter, and no self-hosted job unpacks a tool cache into
 * the **machine's** Go roots. Or this fails.
 *
 * # The failure mode it exists to end
 *
 * The fifth and sixth instalments of one defect, and the last two of the audit filed as #341.
 * `runs-on: ubuntu-latest` gave every workflow a machine destroyed after the job, so anything it
 * claimed from that machine — a name, a port, a package root — was claimed from nobody. #298
 * changed that one line to `[self-hosted, Linux, X64, build]`, five machines that are not
 * destroyed, and each workflow became latently broken in whichever guarantee it happened to use.
 * Three siblings already guard three of those resources:
 *
 *   - `check-workflow-container-hygiene.mjs` (#320) — containers started by fixed name;
 *   - `check-workflow-runner-tools.mjs` (#323) — binaries only a hosted image ships;
 *   - `check-workflow-shared-state.mjs` (#318, #322) — `/tmp` paths, and the e2e server's port.
 *
 * This one covers the three #341 found that a *file* can fix.
 *
 * **Rule 1 — a service container may not publish a fixed host port.** The container guard puts
 * `services:` containers out of *its* scope, correctly: the runner names them itself and removes
 * them in its post-job hook, so the name conflict that wedged `services-image.yml` cannot happen.
 * The **port** is the unguarded half of the same statement. That hook does not run when the runner
 * *dies*, and #330 measured exactly that on **15 of 40 jobs** on the `fuji-*` machines — every
 * death on the `Test` step, annotated "the self-hosted runner lost communication with the server".
 * The surviving Postgres then holds 5432, and the next job on that machine dies at "Initialize
 * containers" with `Bind for 0.0.0.0:5432 failed: port is already allocated` — **before its first
 * step**, so no amount of pre-flight cleanup inside that job can recover it. The fix is not to
 * claim the port: name only the container port (`5432/tcp`) and read the one Docker chose from
 * `job.services.<id>.ports['5432']`. A stranded container then holds a port nothing asks for
 * again.
 *
 * **Rule 2 — `pip install` goes into a venv under `$RUNNER_TEMP`.** `agent-context` installed
 * `apm-cli` into whatever interpreter `setup-python` selected, which on this fleet is a tool cache
 * *on the machine*: shared with every later job on that agent, and with every other repository it
 * serves. `--user` and `pipx` are not fixes — `~/.local` is as shared as the tool cache. Only a
 * prefix the runner empties per job is scoped to the job, and `$RUNNER_TEMP` is that prefix.
 *
 * **Rule 3 — `actions/setup-go` on a self-hosted runner sets `cache: false`.** Its cache is
 * `~/go/pkg/mod` and `~/.cache/go-build`: two directories on the *machine*, outside the workspace,
 * shared with every later job on that agent and with every other repository it serves. On
 * `ubuntu-latest` both started empty every job, which is the whole reason unpacking a tarball into
 * them was safe. Since #298 they do not, and Go writes its module cache read-only, so `tar` cannot
 * overwrite what is already there. Measured on this repository's own runs: job `97688527256`
 * (`client e2e`, 2026-08-25) pulled 507 MB, printed **20,697** lines of `Cannot open: File exists`
 * and ended `Failed to restore` / `Cache is not found`; job `97556901926`
 * (`rust (daemon crates, linux)`, 2026-08-24) did the same at 339 MB. #341 records one occasion
 * where it failed the step outright and the `client e2e` log then held no Playwright output at
 * all. The restore buys nothing on this fleet, so the rule is to stop asking for it.
 *
 * **Rule 4 — `Swatinem/rust-cache` on a self-hosted runner sets `cache-bin: false`.** The action
 * records every regular file in `~/.cargo/bin` when the job starts and, in its post step, *deletes*
 * those files (`cleanBin`), so that only binaries the job itself installed go into the cache. On a
 * hosted image that directory is thrown away with the machine. On this fleet it is the machine's
 * own `~/.cargo/bin`, so the post step deleted the real `rustup` binary (the `cargo`/`rustc`
 * proxies are symlinks, which it skips) and every later Rust job reinstalled rustup over the
 * network. Measured 2026-10-18: every recent `rust` job on hnd-runner-01 downloaded the rustup
 * installer, and `cargo deny` on liu-linux-01 failed when that download hit a TLS EOF (run
 * 39040373883, attempt 1). With `cache-bin: false` the post step skips `cleanBin` and the cache no
 * longer includes `~/.cargo/bin`, so the action never deletes from it or restores into it.
 *
 * **Only self-hosted jobs.** `crates` runs on `windows-latest`, a hosted image destroyed after the
 * job, where `GOMODCACHE` really is empty and the restore really does help. A rule that ignored
 * `runs-on` would slow an ephemeral runner down to fix a problem it does not have — the mirror
 * image of the mistake this whole family exists to catch.
 *
 * # Exactly what it checks, and exactly what it does not
 *
 * Rule 1 reads the `ports:` entries of every `services:` block in every workflow, in either YAML
 * spelling (a flow sequence `ports: ['5432/tcp']` and a block sequence of `- 5432/tcp`). An entry
 * is a violation when, after an optional `/tcp` or `/udp` suffix, it still contains a `:` — that
 * colon *is* the host side of the mapping. `5432`, `5432/tcp` and `5432/udp` pass. A service
 * written as a **flow mapping** on one line is reported as *unreadable* rather than skipped: this
 * scanner cannot see the `ports:` inside one, and "I cannot see this" must not print the same as
 * "this is fine".
 *
 * Rule 2 reads a step's **`run:` body only**, and only the word in **command position**: `echo pip
 * install` is prose, and a step *named* "Install the compiler" is not one that installs anything.
 * `pip`, `pip3`, `/usr/bin/pip` and `python -m pip` all count, and so does any of them behind a
 * wrapper with options (`sudo -E`, `env -i`, `command --`). An install passes when the interpreter
 * it runs is **rooted at** `$RUNNER_TEMP/` or `${RUNNER_TEMP}/`, or when `--target`/`--prefix`/
 * `--root` is. A path that merely *contains* the letters `RUNNER_TEMP` does not count.
 *
 * Rule 3 reads the `uses:` of every step, the `runs-on:` of the job it sits in, and the `cache:`
 * key of that step's `with:` block. `cache-dependency-path:` is not `cache:` and does not satisfy
 * it. A job whose `runs-on` this scanner cannot read — an absent key, a form it fails to join, or
 * a `${{ }}` expression that resolves at run time — is **reported** when it contains a `setup-go`
 * step rather than assumed to be hosted, for the same reason rule 1 reports a flow mapping.
 * `runs-on: ${{ matrix.os }}` was a live hole in the first draft: readable text, no `self-hosted`
 * in it, silently skipped. Guessing "hosted" there would be #341's own assumption, in the guard.
 *
 * Rule 4 is the same scanner pointed at `Swatinem/rust-cache@` and its `cache-bin:` key, with the
 * same fences: a comment cannot satisfy it, only the step's own `with:` mapping counts, an
 * unreadable `runs-on` fails closed, and every raw mention must parse as a step.
 *
 * **Comments are stripped before every match, whole-line and trailing**, and **folded scalars
 * (`run: >`) are joined**. Neither is tidiness. This repository has already shipped a check that
 * accepted a *comment* mentioning `NAME=1` as proof a workflow set it (see
 * `check-test-env-gates.mjs`), and a probe workflow that hid two of three `docker run`s from the
 * container guard purely by being folded across lines. Both files this script guards now carry
 * comments naming `5432:5432` and `pip install` **on purpose**, so a regression in the strip fails
 * this script on the repository's own workflows rather than waiting to be noticed.
 *
 * **Not checked, deliberately:**
 *
 *   - **Fixed host ports a *step* binds.** `services-image.yml` runs three containers with
 *     `--network host`, which holds 8788, 8790 and 8080. Whether that is safe is a property of the
 *     fleet rather than of any file: one runner agent per machine makes it so, two would not.
 *     Re-measured 2026-08-20 — five agents, five distinct `Machine name`s, and the single
 *     apparently-overlapping pair on `fuji-runner-03` is a #330 death whose `completed_at` is the
 *     *server* giving up ten minutes after the agent went quiet. Recorded in that workflow's
 *     pre-flight comment. A lexical check can see none of that.
 *   - **Everything that is provisioning.** `RUNNER_TOOL_CACHE`, `~/.cargo`, `~/.rustup` and
 *     `crates/target` grow across every run and every repository an agent serves (#341's fourth
 *     item). A workflow step must **not** police them: a cleanup step here would delete a cache
 *     another repository's job is mid-way through using, which is worse than the disk it frees.
 *     That belongs to whoever owns the machines. Rule 3 is not an exception to this, and the
 *     distinction is narrower than it first reads: `go build` still populates `~/go/pkg/mod` and
 *     `~/.cache/go-build` on the machine, and rule 3 does not stop it. What rule 3 forbids is
 *     *unpacking a tool-cache archive over* those roots - half a gigabyte of another run's tree,
 *     laid down by `tar` over files Go wrote read-only. A cache Go maintains and reuses for itself
 *     is the normal cost of running Go on a persistent box; importing one is what fails.
 *   - **`Swatinem/rust-cache` and `setup-node`'s pnpm store**, which are the same shape as rule 3
 *     and are deliberately left alone. Both restore *successfully* on this fleet — `Cache restored
 *     successfully`, 328 MB and 507 MB, in the same two jobs rule 3 cites — so there is nothing
 *     there to fix, and switching them off would trade a working cache for a slower job. Add them
 *     when one of them is measured failing, not before.
 *   - **`npm i -g`, `cargo install`, `go install`.** The same shape as rule 2, and absent from
 *     this repository today. They arrive through *actions* (`setup-node`, `rust-toolchain`) whose
 *     install roots are the provisioning concern above, so a rule about them would be a rule about
 *     one spelling of something already out of scope. Add one when a `run:` body wants it.
 *   - **Whether the port a job resolves is the one it then uses.** Rule 1 checks that no port is
 *     claimed; it cannot check that `job.services.<id>.ports` is read correctly afterwards. The
 *     workflows fail loudly on an empty value for that half.
 *
 * So the claim is: *no service container in this repository binds a port by number, no step
 * installs Python packages where the next job would inherit them, and no self-hosted job asks
 * `setup-go` to unpack a cache archive over the machine's Go roots.* It is **not**: *nothing this
 * repository runs can wedge a machine*, and it is not *nothing writes to a machine root* - `go
 * build` still does, and is meant to.
 *
 * Run it: `pnpm check:workflow-machine-scope`, or the `node` job's step of the same name.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");

/**
 * `pip`, `pip3`, and any path ending in one.
 *
 * The path prefix is `\S*\/` rather than `\/\S*\/` on purpose: the *compliant* spelling this rule
 * asks for is `"$RUNNER_TEMP/apm-venv/bin/pip"`, which starts with a variable rather than a slash.
 * Requiring a leading `/` made rule 2 see zero installs in a repository that performs one - a
 * guard that cannot fail, which is the bug this family exists to prevent.
 */
const PIP = /^(?:\S*\/)?pip[\d.]*$/;
/** `python`, `python3`, `python3.12`, and any path ending in one. */
const PYTHON = /^(?:\S*\/)?python[\d.]*$/;
/** Shell words that precede a command without being one, and `VAR=value` prefixes. */
const NOT_A_COMMAND =
  /^(?:!|if|then|elif|else|fi|while|until|do|done|case|esac|in|\{|\}|sudo|env|command|exec|nohup|time|timeout|xargs|nice|setsid)$|^[A-Za-z_]\w*=/;

/**
 * Everything before an unquoted `#` that opens a comment.
 *
 * The quote tracking is `check-workflow-runner-tools.mjs`'s, and it is here for the reason that
 * script gives: a naive strip loses the real command in `echo "see # below"; pip install x`, and a
 * rule that silently stops seeing half a line is a rule that passes for the wrong reason. Its own
 * copy rather than a shared import, like every guard in this family, so a change to one script's
 * parsing cannot quietly move another script's verdict.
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
 * A workflow's text as a shell would see it: whole-line comments gone, folded scalars joined,
 * line continuations joined, trailing comments stripped.
 *
 * The trailing strip runs *after* the fold so a comment cannot swallow the line a folded block was
 * joined onto.
 *
 * **The key is kept on the joined line**, which is the difference from the sibling guards' copy of
 * this function and is not cosmetic. Dropping it turns `run: >` into a bare command with no `run:`
 * in front, `runBody` then finds no `run:` key in the step, and rule 2 stops seeing the install
 * entirely — a violation made invisible purely by being folded, which is the exact trap a probe
 * workflow once sprang on the container guard. This was a real hole in the first draft, found by
 * the probe cases in the falsification pass; the direction matters, because the siblings' rules
 * *require* things to be present, so the same hole makes them red, while this one's rules *forbid*
 * things, so it made this one green.
 *
 * @param {string} text
 */
function executable(text) {
  const lines = text.split(/\r?\n/).filter((line) => !/^\s*#/.test(line));
  /** @type {string[]} */
  const out = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const folded = /^(\s*)((?:-\s+)?[\w.-]+:)\s*>[-+]?\s*$/.exec(line);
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
    out.push(`${" ".repeat(owner)}${folded[2]} ${parts.join(" ")}`);
  }
  return out
    .join("\n")
    .replace(/\\\r?\n\s*/g, " ")
    .split(/\r?\n/)
    .map((line) => withoutComment(line))
    .join("\n");
}

/**
 * Every `ports:` entry of every `services:` block, tagged with the job and the service it belongs
 * to.
 *
 * Indentation-relative rather than hard-coded columns: the block starts at whatever column
 * `services:` sits on, service ids are the first level under it, and `ports:` is anything deeper.
 * `indent >= 4` is what stops `services-image.yml`'s *job* — which is called `services` — from
 * being read as a service block; a job id sits at column 2 and a job's keys at column 4.
 *
 * A hand-rolled scanner, like all three siblings carry, for the reason they give: the repository
 * root has no YAML dependency and this check runs in the `node` job before `pnpm install` would
 * help.
 *
 * **A form this scanner cannot read is reported, not skipped.** YAML lets a service be a flow
 * mapping — `postgres: { image: postgres:17, ports: ['5432:5432'] }`, or an inline
 * `services: {...}` — and a line-oriented scanner does not see the `ports:` inside one. Nothing in
 * this repository is written that way and the answer is not a more elaborate parser; it is to say
 * so, because the alternative is a fixed host port that this check reports as clean. Raised by the
 * Codex pass on the #341 PR.
 *
 * @param {string} source
 * @returns {{ entries: { job: string, service: string, entry: string }[], unreadable: string[] }}
 */
function servicePortsOf(source) {
  /** @type {{ job: string, service: string, entry: string }[]} */
  const entries = [];
  /** @type {string[]} */
  const unreadable = [];
  let job = "(unknown job)";
  let servicesIndent = -1;
  let serviceIndent = -1;
  let service = "(unnamed service)";
  let portsIndent = -1;
  let inPorts = false;

  /** @param {string} raw */
  const push = (raw) => {
    const bare = raw
      .trim()
      .replace(/^["']|["']$/g, "")
      .trim()
      .replace(/\/(?:tcp|udp)$/i, "");
    if (bare === "") return;
    entries.push({ job, service, entry: bare });
  };

  /** @param {string} inline */
  const pushFlow = (inline) => {
    for (const part of inline.replace(/^\[/, "").replace(/\]$/, "").split(",")) push(part);
  };

  for (const line of executable(source).split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const indent = line.length - line.trimStart().length;

    if (servicesIndent !== -1 && indent <= servicesIndent) {
      servicesIndent = -1;
      serviceIndent = -1;
      inPorts = false;
    }
    if (servicesIndent === -1) {
      const jobId = /^ {2}([\w.-]+):/.exec(line);
      if (jobId !== null) job = jobId[1];
      if (/^\s*services:\s*\S/.test(line) && indent >= 4) {
        unreadable.push(
          `job "${job}" writes its \`services:\` as an inline mapping, which this line-oriented ` +
            `scanner cannot read - so it cannot tell whether a service in it publishes a fixed ` +
            `host port. Write it as a block mapping.`,
        );
      }
      if (/^\s*services:\s*$/.test(line) && indent >= 4) {
        servicesIndent = indent;
        serviceIndent = -1;
        service = "(unnamed service)";
        inPorts = false;
      }
      continue;
    }

    if (serviceIndent === -1) serviceIndent = indent;
    if (indent <= serviceIndent) {
      const id = /^\s*([\w.-]+):\s*$/.exec(line);
      service = id === null ? "(unnamed service)" : id[1];
      if (id === null) {
        const named = /^\s*([\w.-]+):\s*\S/.exec(line);
        unreadable.push(
          `job "${job}" declares service "${named?.[1] ?? line.trim()}" on one line, which this ` +
            `line-oriented scanner cannot read - so it cannot tell whether that service publishes ` +
            `a fixed host port. Write it as a block mapping.`,
        );
      }
      inPorts = false;
      continue;
    }

    const ports = /^\s*ports:\s*(.*)$/.exec(line);
    if (ports !== null) {
      const inline = (ports[1] ?? "").trim();
      inPorts = inline === "";
      portsIndent = indent;
      if (!inPorts) pushFlow(inline);
      continue;
    }
    if (inPorts && indent > portsIndent) {
      const item = /^\s*-\s*(.+?)\s*$/.exec(line);
      if (item !== null) {
        push(item[1] ?? "");
        continue;
      }
    }
    inPorts = false;
  }
  return { entries, unreadable };
}

/**
 * Steps of every job in one workflow, tagged with the job they belong to.
 *
 * The scanner `check-workflow-shared-state.mjs` carries, and its own copy for the same reason.
 *
 * @param {string} source
 * @returns {{ job: number, name: string, text: string }[]}
 */
function stepsOf(source) {
  const lines = source.split(/\r?\n/);
  /** @type {{ job: number, name: string, text: string }[]} */
  const steps = [];
  let inSteps = false;
  let stepIndent = -1;
  let job = -1;
  /** @type {string[] | null} */
  let current = null;

  const flush = () => {
    if (current === null) return;
    const text = current.join("\n");
    const first = current[0] ?? "";
    const marker = /^(\s*)-(\s+)/.exec(first);
    const keyIndent = marker === null ? -1 : marker[1].length + 1 + marker[2].length;
    /** @param {string} want */
    const key = (want) => {
      if (keyIndent < 0) return null;
      const onFirst = new RegExp(`^\\s*-\\s+${want}:[ \\t]*(.*?)\\s*$`).exec(first);
      if (onFirst !== null) return onFirst[1] ?? null;
      const later = new RegExp(`^[ ]{${keyIndent}}${want}:[ \\t]*(.*?)\\s*$`, "m").exec(text);
      return later?.[1] ?? null;
    };
    const name = key("name") ?? key("uses") ?? "(unnamed step)";
    steps.push({ job, name: name.replace(/^["']|["']$/g, ""), text });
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
 * The shell a step actually runs: the body of its `run:` key and nothing else.
 *
 * Rule 2 asks what a step *does*, so it must not read what a step is *called* or what its `env:`
 * says. A step named "Install the compiler" is not a step that installs one — that is the
 * deleted-step-left-as-prose trap wearing a different hat.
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
    const head = (run[2] ?? "").trim();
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
 * Every `actions/setup-go` step, with the job it sits in, that job's `runs-on`, and the `cache:`
 * of that step's own `with:` mapping.
 *
 * Hand-rolled for the reason all four siblings give: the repository root has no YAML dependency
 * and this runs in the `node` job before `pnpm install` would help.
 *
 * `executable()` first, so a **comment** naming `cache: false` cannot satisfy rule 3. That is not
 * hypothetical tidiness — this repository has already shipped a check that read a comment as
 * proof of a setting (`check-test-env-gates.mjs`), and `ci.yml` now carries a long comment about
 * `cache: false` directly above the one step that deliberately does *not* set it.
 *
 * Four things here are answers to specific holes the Codex pass on this change found in the first
 * draft, each of which had the guard green over a workflow it should have failed:
 *
 *   - **`uses:` is read from anywhere at the step's key column, not only off the `-`.** The draft
 *     matched `- uses: actions/setup-go@…` and nothing else, so the ordinary
 *     `- name: Set up Go` / `uses: …` spelling walked straight past the rule.
 *   - **`cache:` is read from the step's own `with:` mapping, at that mapping's own indent.** The
 *     draft scanned the whole step body, so a `cache: false` under `env:` — or in any other nested
 *     block — satisfied it, and a later stray key overrode the real one.
 *   - **`runs-on:` values this scanner cannot resolve are returned `null`.** A block *mapping*
 *     (`runs-on:` / `group: …`), a flow mapping, or a YAML alias contains no `self-hosted` and so
 *     read as "hosted, skip it" — the exact assumption #341 is about, reproduced inside the guard.
 *   - **The count of steps parsed is compared with the count of raw `actions/setup-go@` mentions.**
 *     A `> 0` fence only proves *one* step matched; this proves *every* one did, and is what turns
 *     any future YAML form this scanner cannot read into a red run instead of a silent skip.
 *
 * @param {string} source
 * @returns {{
 *   steps: { job: string, runsOn: string | null, cache: string | null, unreadable: string | null }[],
 *   mentions: number,
 * }}
 */
function goSetupsOf(source) {
  return stepSettingsOf(source, "actions/setup-go", "cache");
}

/**
 * Every step that uses `action`, with its job, that job's `runs-on`, and the value of `want` in
 * the step's own `with:` mapping. `goSetupsOf` is this for `setup-go`'s `cache:`; rule 4 is this for
 * `rust-cache`'s `cache-bin:`. The value is returned as `cache` whatever key was asked for.
 *
 * @param {string} source
 * @param {string} action  the action's `owner/name`, without `@`
 * @param {string} want    the `with:` key whose value is wanted
 */
function stepSettingsOf(source, action, want) {
  const body = executable(source);
  const lines = body.split(/\r?\n/);
  const escaped = action.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const mentions = (body.match(new RegExp(`${escaped}@`, "g")) ?? []).length;
  /** @type {{ job: string, cache: string | null, unreadable: string | null }[]} */
  const steps = [];
  /** @type {Map<string, string | null>} */
  const runsOnOf = new Map();
  let inJobs = false;
  let job = "(unknown job)";
  let inSteps = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "") continue;
    const indent = line.length - line.trimStart().length;

    // Only keys under a top-level `jobs:` are jobs. `on:` and `concurrency:` also carry keys at
    // column 2, and latching `job` onto one of those would tag a step with a neighbour's runs-on.
    if (indent === 0) {
      inJobs = /^jobs:\s*$/.test(line);
      inSteps = false;
      continue;
    }
    if (!inJobs) continue;

    const jobId = /^ {2}(?:"([^"]+)"|'([^']+)'|([\w.-]+)):\s*$/.exec(line);
    if (jobId !== null) {
      job = jobId[1] ?? jobId[2] ?? jobId[3] ?? "(unnamed job)";
      if (!runsOnOf.has(job)) runsOnOf.set(job, null);
      inSteps = false;
      continue;
    }

    if (indent <= 4) inSteps = /^ {4}steps:\s*$/.test(line);

    const runs = /^ {4}runs-on:\s*(.*)$/.exec(line);
    if (runs !== null) {
      const inline = (runs[1] ?? "").trim();
      // A flow mapping or an alias names a runner group rather than a label list. Neither can be
      // classified by looking for the word `self-hosted`, so neither is guessed at.
      if (inline !== "") {
        runsOnOf.set(job, /^[{*]/.test(inline) ? null : inline);
        continue;
      }
      /** @type {string[]} */
      const parts = [];
      while (index + 1 < lines.length) {
        const next = lines[index + 1] ?? "";
        if (next.trim() === "") {
          index += 1;
          continue;
        }
        if (next.length - next.trimStart().length <= 4) break;
        const item = /^\s*-\s*(.+?)\s*$/.exec(next);
        if (item === null) break;
        parts.push(item[1] ?? "");
        index += 1;
      }
      runsOnOf.set(job, parts.length === 0 ? null : parts.join(", "));
      continue;
    }

    if (!inSteps) continue;
    const marker = /^(\s*)-(\s+)\S/.exec(line);
    if (marker === null) continue;
    const stepIndent = marker[1].length;
    const keyIndent = stepIndent + 1 + marker[2].length;

    /** @type {string[]} */
    const block = [line];
    while (index + 1 < lines.length) {
      const next = lines[index + 1] ?? "";
      if (next.trim() !== "" && next.length - next.trimStart().length <= stepIndent) break;
      block.push(next);
      index += 1;
    }

    const text = block.join("\n");
    const first = block[0] ?? "";
    /** @param {string} name */
    const key = (name) => {
      const onFirst = new RegExp(`^\\s*-\\s+${name}:[ \\t]*(.*?)\\s*$`).exec(first);
      if (onFirst !== null) return onFirst[1] ?? null;
      const later = new RegExp(`^[ ]{${keyIndent}}${name}:[ \\t]*(.*?)\\s*$`, "m").exec(text);
      return later?.[1] ?? null;
    };

    const uses = (key("uses") ?? "").replace(/^["']|["']$/g, "");
    if (!uses.startsWith(`${action}@`)) continue;

    const withValue = key("with");
    if (withValue === null) {
      steps.push({ job, cache: null, unreadable: null });
      continue;
    }
    if (withValue !== "") {
      steps.push({
        job,
        cache: null,
        unreadable: "its `with:` is written as an inline mapping, which this line-oriented scanner cannot read",
      });
      continue;
    }

    // `cache:` at the `with:` mapping's own indent, first occurrence, and nothing deeper. This is
    // what stops an unrelated `cache:` under `env:` or inside a nested block from answering for it.
    const withEntries = new RegExp(`^[ ]{${keyIndent}}with:[ \\t]*$`, "m");
    const after = text.slice(text.search(withEntries)).split(/\r?\n/).slice(1);
    /** @type {string | null} */
    let cache = null;
    let entryIndent = -1;
    for (const entry of after) {
      if (entry.trim() === "") continue;
      const at = entry.length - entry.trimStart().length;
      if (at <= keyIndent) break;
      if (entryIndent === -1) entryIndent = at;
      if (at !== entryIndent) continue;
      const found = new RegExp(`^[ ]{${entryIndent}}${want}:[ \\t]*(\\S+)\\s*$`).exec(entry);
      if (found !== null) {
        cache = (found[1] ?? "").replace(/^["']|["']$/g, "").toLowerCase();
        break;
      }
    }
    steps.push({ job, cache, unreadable: null });
  }

  return {
    steps: steps.map((step) => ({
      job: step.job,
      runsOn: runsOnOf.get(step.job) ?? null,
      cache: step.cache,
      unreadable: step.unreadable,
    })),
    mentions,
  };
}

/** `"pip"` and `'/usr/bin/pip'` are both `/usr/bin/pip`. */
const unquoted = (word) => word.replace(/^["']+|["']+$/g, "");

/**
 * A path *rooted at* `$RUNNER_TEMP`, in either spelling.
 *
 * The `$` and the trailing `/` are both load-bearing, and this was a plain substring test until
 * the Codex pass on the #341 PR pointed out that `/opt/shared/RUNNER_TEMP/bin/pip` satisfied it.
 * It does not write anywhere the runner empties.
 */
const UNDER_RUNNER_TEMP = /\$\{?RUNNER_TEMP\}?\//;

/**
 * Every Python package install a shell body performs, and whether it is scoped to this job.
 *
 * Fragments are split on the separators a shell splits on, leading keywords, wrappers, `VAR=value`
 * prefixes **and the options those wrappers take** are dropped, and only the word that lands in
 * command position counts — so `echo pip install x` is prose rather than an install.
 *
 * Dropping the options is what makes `sudo -E pip install`, `env -i pip install` and
 * `command -- pip install` count. Without it the scanner skipped `sudo`, landed on `-E`, decided
 * that was not `pip`, and moved on — the header claimed installs behind `sudo` were caught and
 * only the option-free spelling was. Also from the Codex pass on #341. A fragment that opens with
 * an option and never reaches a command word simply has no command, which is harmless.
 *
 * @param {string} body
 * @returns {{ command: string, scoped: boolean }[]}
 */
function pythonInstalls(body) {
  /** @type {{ command: string, scoped: boolean }[]} */
  const found = [];
  for (const fragment of body.split(/[\n;&|()`]/)) {
    const words = fragment.trim().split(/\s+/).filter(Boolean);
    let index = 0;
    while (index < words.length) {
      const word = unquoted(words[index] ?? "");
      if (!NOT_A_COMMAND.test(word) && !word.startsWith("-")) break;
      index += 1;
    }
    const command = unquoted(words[index] ?? "");
    if (command === "") continue;
    const rest = words.slice(index + 1).map(unquoted);

    const viaPip = PIP.test(command) && rest[0] === "install";
    const viaModule =
      PYTHON.test(command) && rest[0] === "-m" && rest[1] === "pip" && rest[2] === "install";
    if (!viaPip && !viaModule) continue;

    const target = /--(?:target|prefix|root)[= ]\s*["']?\$\{?RUNNER_TEMP\}?\//.test(fragment);
    found.push({ command: fragment.trim(), scoped: UNDER_RUNNER_TEMP.test(command) || target });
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

let portsScanned = 0;
let installsScanned = 0;
let stepsScanned = 0;
let goSetupsScanned = 0;
let goSetupsFenced = 0;
let rustCachesScanned = 0;
let rustCachesFenced = 0;

for (const file of files) {
  const where = relative(ROOT, file).replaceAll("\\", "/");
  const source = readFileSync(file, "utf8");

  // Rule 1: a service container may not claim a host port by number.
  const services = servicePortsOf(source);
  for (const complaint of services.unreadable) problems.push(`${where}: ${complaint}`);
  for (const { job, service, entry } of services.entries) {
    portsScanned += 1;
    if (!entry.includes(":")) continue;
    const container = entry.split(":").pop();
    problems.push(
      `${where}: job "${job}" publishes service "${service}" on the fixed host port ` +
        `\`${entry}\`.\n` +
        `    Since #298 the runner is not destroyed between jobs, and a runner that dies mid-job ` +
        `runs no post-job hook - #330 measured that on 15 of 40 jobs on the \`fuji-*\` machines. ` +
        `The surviving container then holds that port, and the next job on the machine fails at ` +
        `"Initialize containers", before any step of its own can reclaim anything.\n` +
        `    Name only the container port (\`${container}/tcp\`) and read the one Docker chose ` +
        `from \`job.services.${service}.ports['${container}']\` in a step, where the \`job\` ` +
        `context is available.`,
    );
  }

  // Rule 3: a self-hosted job may not unpack a tool cache into the machine's Go roots.
  const goSetups = goSetupsOf(source);
  if (goSetups.steps.length !== goSetups.mentions) {
    problems.push(
      `${where}: ${goSetups.mentions} mention(s) of \`actions/setup-go@\` but only ` +
        `${goSetups.steps.length} step(s) parsed, so rule 3 did not see them all.\n` +
        `    A form this line-oriented scanner cannot read must not read as compliant. Either ` +
        `write the step as a block mapping under \`steps:\`, or teach \`goSetupsOf\` the form.`,
    );
  }
  for (const { job, runsOn, cache, unreadable } of goSetups.steps) {
    goSetupsScanned += 1;
    // `self-hosted` first: a literal label settles the machine class whatever else the value
    // contains, so `[self-hosted, Linux, '${{ matrix.pool }}']` is enforced rather than refused.
    const selfHosted = runsOn !== null && /\bself-hosted\b/i.test(runsOn);
    if (!selfHosted) {
      // Only now does an unresolvable value matter - and it fails closed, because "no
      // `self-hosted` in the text" is not the same claim as "this job is on a hosted image".
      if (runsOn === null || runsOn.includes("${{")) {
        problems.push(
          `${where}: job "${job}" runs \`actions/setup-go\`, but this scanner cannot read its ` +
            `\`runs-on\` (${runsOn === null ? "no readable key" : `\`${runsOn}\``}) - so it ` +
            `cannot tell whether that job is on the persistent fleet, where the action's cache ` +
            `writes into \`~/go/pkg/mod\` on the machine.\n` +
            `    Write \`runs-on\` as a literal, or name \`self-hosted\` in it explicitly. An ` +
            `expression, a runner \`group:\` and a YAML alias all resolve at run time, and ` +
            `guessing "hosted" for them is the assumption #341 is about.`,
        );
      }
      continue;
    }
    goSetupsFenced += 1;
    if (unreadable !== null) {
      problems.push(
        `${where}: job "${job}" runs \`actions/setup-go\` on the persistent fleet and ` +
          `${unreadable} - so rule 3 cannot tell whether it sets \`cache: false\`.\n` +
          `    Write \`with:\` as a block mapping.`,
      );
      continue;
    }
    if (cache === "false") continue;
    const asked =
      cache === null ? "no `cache:` key, so caching is on by default" : `\`cache: ${cache}\``;
    problems.push(
      `${where}: job "${job}" runs \`actions/setup-go\` on \`${runsOn}\` with ${asked}.\n` +
        `    That cache is \`~/go/pkg/mod\` and \`~/.cache/go-build\` - directories on the ` +
        `*machine*, outside the workspace, shared with every later job on the agent and with ` +
        `every other repository it serves. Since #298 they are not empty when the job starts, ` +
        `and Go writes its module cache read-only, so \`tar\` cannot overwrite what is there: ` +
        `measured at 507 MB pulled and 20,697 \`Cannot open: File exists\` lines before ` +
        `\`Failed to restore\` (job 97688527256, 2026-08-25).\n` +
        `    Set \`cache: false\`. The modules come from the machine's own \`GOMODCACHE\` or ` +
        `from the proxy either way - both were measured building fine after the restore ` +
        `reported \`Cache is not found\`.`,
    );
  }

  // Rule 4: a self-hosted job's rust-cache may not delete the machine's own `~/.cargo/bin`.
  const rustCaches = stepSettingsOf(source, "Swatinem/rust-cache", "cache-bin");
  if (rustCaches.steps.length !== rustCaches.mentions) {
    problems.push(
      `${where}: ${rustCaches.mentions} mention(s) of \`Swatinem/rust-cache@\` but only ` +
        `${rustCaches.steps.length} step(s) parsed, so rule 4 did not see them all.\n` +
        `    Write the step as a block mapping under \`steps:\`, or teach \`stepSettingsOf\` the form.`,
    );
  }
  for (const { job, runsOn, cache: cacheBin, unreadable } of rustCaches.steps) {
    rustCachesScanned += 1;
    const selfHosted = runsOn !== null && /\bself-hosted\b/i.test(runsOn);
    if (!selfHosted) {
      if (runsOn === null || runsOn.includes("${{")) {
        problems.push(
          `${where}: job "${job}" runs \`Swatinem/rust-cache\`, but this scanner cannot read ` +
            `its \`runs-on\` (${runsOn === null ? "no readable key" : `\`${runsOn}\``}) - so it ` +
            `cannot tell whether the post step's \`~/.cargo/bin\` cleanup would run on a ` +
            `persistent machine.\n` +
            `    Write \`runs-on\` as a literal, or name \`self-hosted\` in it explicitly.`,
        );
      }
      continue;
    }
    rustCachesFenced += 1;
    if (unreadable !== null) {
      problems.push(
        `${where}: job "${job}" runs \`Swatinem/rust-cache\` on the persistent fleet and ` +
          `${unreadable} - so rule 4 cannot tell whether it sets \`cache-bin: false\`.\n` +
          `    Write \`with:\` as a block mapping.`,
      );
      continue;
    }
    if (cacheBin === "false") continue;
    const asked =
      cacheBin === null
        ? "no `cache-bin:` key, so it defaults to true"
        : `\`cache-bin: ${cacheBin}\``;
    problems.push(
      `${where}: job "${job}" runs \`Swatinem/rust-cache\` on \`${runsOn}\` with ${asked}.\n` +
        `    Its post step deletes every regular file that was in \`~/.cargo/bin\` when the job ` +
        `started. On this fleet that is the machine's own \`~/.cargo/bin\`, so it deletes the ` +
        `real \`rustup\`, and the next Rust job reinstalls it over the network - measured on ` +
        `every \`rust\` job on hnd-runner-01, and as a TLS-EOF failure of \`cargo deny\` on ` +
        `liu-linux-01 (run 39040373883).\n` +
        `    Set \`cache-bin: false\`. Nothing on this fleet needs \`~/.cargo/bin\` cached: ` +
        `it is never empty.`,
    );
  }

  // Rule 2: a Python package install may not write into the machine's interpreter.
  const steps = stepsOf(source);
  if (steps.length === 0) {
    problems.push(`${where}: no steps were parsed - the scanner in this script has stopped matching`);
    continue;
  }
  stepsScanned += steps.length;
  for (const step of steps) {
    for (const { command, scoped } of pythonInstalls(runBody(step.text))) {
      installsScanned += 1;
      if (scoped) continue;
      problems.push(
        `${where}: step "${step.name}" runs \`${command}\`, which installs into the machine's ` +
          `Python.\n` +
          `    On this fleet that is a tool cache on a persistent box, shared with every later ` +
          `job on the agent and with every other repository it serves. \`--user\` and \`pipx\` ` +
          `are not fixes - \`~/.local\` is as shared as the tool cache.\n` +
          `    Build a venv under \`"$RUNNER_TEMP"\`, install into it, and put its \`bin\` on ` +
          `\`$GITHUB_PATH\`; the runner empties \`$RUNNER_TEMP\` for every job.`,
      );
    }
  }
}

// A check that finds nothing to check passes for free, which is this script's own version of the
// bug it exists to catch. Two service blocks, one `pip install` and six `setup-go` steps - five of
// them self-hosted - exist today; if any count reaches zero it is either a real change, in which
// case the rule and its `pnpm` entry want revisiting, or the scanner has quietly stopped matching,
// which is the case worth shouting about. `goSetupsFenced` is counted separately from
// `goSetupsScanned` on purpose: six steps of which none is self-hosted would leave rule 3 with
// nothing to enforce while still looking like it had scanned something.
if (
  problems.length === 0 &&
  (portsScanned === 0 ||
    installsScanned === 0 ||
    stepsScanned === 0 ||
    goSetupsScanned === 0 ||
    goSetupsFenced === 0 ||
    rustCachesScanned === 0 ||
    rustCachesFenced === 0)
) {
  problems.push(
    `nothing was scanned (${stepsScanned} step(s), ${portsScanned} service port(s), ` +
      `${installsScanned} python install(s), ${goSetupsScanned} setup-go step(s) of which ` +
      `${goSetupsFenced} self-hosted, ${rustCachesScanned} rust-cache step(s) of which ` +
      `${rustCachesFenced} self-hosted), so this check proved nothing.\n` +
      "    Either the scanner has stopped matching `services:` / `ports:` / `run:` / `uses:`, or\n" +
      "    the thing a rule guards is gone from this repository - in which case delete that rule\n" +
      "    and say so in the header rather than leaving it here to pass for free.",
  );
}

const reported = [...new Set(problems)];
if (reported.length > 0) {
  console.error(`machine-scoped claims in workflows, ${reported.length} problem(s):\n`);
  for (const problem of reported) console.error(`  - ${problem}\n`);
  process.exit(1);
}

console.log(
  `workflow machine scope: ${portsScanned} service port(s) in ${files.length} workflow(s) name ` +
    `only a container port, the ${installsScanned} python install(s) across ` +
    `${stepsScanned} step(s) each write into a \`$RUNNER_TEMP\` venv, and ${goSetupsFenced} of ` +
    `${goSetupsScanned} \`setup-go\` step(s) run on the persistent fleet with \`cache: false\`, ` +
    `and ${rustCachesFenced} of ${rustCachesScanned} \`rust-cache\` step(s) with ` +
    `\`cache-bin: false\`.`,
);
console.log(
  "Out of scope, by design: ports a step binds itself (a fleet property, not a file one), " +
    "*evicting* tool caches and toolchain roots (provisioning - a cleanup step here would delete " +
    "a cache another repository's job is using), `rust-cache`'s and the pnpm store's *restores* " +
    "(both measured restoring cleanly; rule 4 is about rust-cache's bin cleanup, not its " +
    "restore), and everything the three sibling guards own. See the header.",
);
