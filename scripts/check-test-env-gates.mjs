#!/usr/bin/env node
/**
 * Every environment variable a test file reads is declared here, and every declared **gate** is
 * *assigned its enabling value* by a workflow — or this fails.
 *
 * # The failure mode it exists to end
 *
 * `packages/transport/src/relay-ws-socket.go.test.ts` was gated on `GO_RELAY_CONFORMANCE=1` and
 * nothing in the repository set it — no workflow, no script, no doc. So the entire Go-relay
 * wire-conformance suite for the client the desktop app and the CLI ship skipped everywhere, for
 * months, reporting green. It is an honest `describe.skipIf` rather than a lie, and that is exactly
 * why nobody noticed: a satisfiable gate nobody satisfies looks identical to a suite that passes.
 * Issue #245, and #150's Perforce fixture behind `CADRE_LIVE_P4=1` before it.
 *
 * Both were found by **audit**. An audit is not a mechanism, so this is the mechanism.
 *
 * # Exactly what it checks, and exactly what it does not
 *
 * It is easy to write this check so that it licenses a belief it cannot support, which would be the
 * same defect one level up. So the scope is stated rather than implied.
 *
 * **Scanned** — the three places a gated suite lives in this repo:
 *
 *   1. TypeScript test files under `packages/`: `*.test.ts`, `*.spec.ts`, and the `tsx` forms.
 *   2. Rust **integration** tests: `crates/<crate>/tests/`.
 *   3. Go test files under `services/`: `*_test.go`.
 *
 * **Not scanned, deliberately, and therefore not covered by anything here:**
 *
 *   - **Rust unit tests inside a crate's `src/`.** A `#[cfg(test)] mod tests` shares its file with
 *     production code, where an `env::var` is usually configuration — `CADRE_STARTED_BY` and
 *     `CADRE_REQUIRE_TOKEN` are read by the daemon itself, not by a test deciding whether to run.
 *     Separating the two needs a Rust parser, not a regex, and every live or gated Rust suite in
 *     this repo is an integration test. A gate added to a `src` unit test is invisible here.
 *   - **Test-support helpers**, e.g. `packages/client/src/test-support/` and
 *     `services/api/internal/dbtest/`. `dbtest.go` reads the database DSN through a constant, so
 *     the Go suites' Postgres gate does not appear in a `*_test.go` file at all. `ci.yml`'s `go-db`
 *     job fences that one directly, by allowlisting the skips it tolerates by name.
 *   - **Reads a lexical scanner cannot see.** {@link TS_ENV} understands `process.env.NAME`,
 *     `process.env["NAME"]` and destructuring (`const { NAME } = process.env`), which is the common
 *     case. It does not understand an alias (`const env = process.env; env[key]`), a computed key,
 *     or a gate decided in an imported helper and re-exported as a boolean. It also cannot tell a
 *     **commented-out** read from a live one, so a declaration can outlive its reader without the
 *     rot check below noticing.
 *
 * So the claim is: *a gate added in the ordinary way, in one of the three scanned scopes, cannot
 * skip everywhere in silence.* It is **not**: *there are no unsatisfied gates in this repository.*
 *
 * # Why a substring match is not enough
 *
 * An earlier version asked whether the variable's **name appeared anywhere** in
 * `.github/workflows/`. That cannot support the claim: this file's own prose and `ci.yml`'s
 * explanatory comments spell gates out as `NAME=1`, so deleting the real `env:` entry and leaving
 * the comment behind kept the check green — and so did assigning `'0'`. Codex found that, and it is
 * the same class of defect as the bug being fixed, which is why the check now parses assignments
 * from comment-stripped lines and compares the **value** against {@link Gate.enablingValue}.
 *
 * An assignment this cannot resolve to that literal — an expression, a secret, another variable —
 * fails rather than passes. It is not able to prove such an assignment enables anything.
 *
 * Run it: `pnpm check:env-gates`, or the `node` job's step of the same name.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

/**
 * @typedef {object} Gate
 * @property {"gate" | "allowlisted-skip" | "opt-out" | "ignored-by-default" | "input" | "tooling"} kind
 *   - `gate` — its value decides whether the tests run at all, and a workflow **must assign it**
 *     {@link Gate.enablingValue}.
 *   - `allowlisted-skip` — a gate nothing sets, whose skip is *enumerated by test name* in a
 *     workflow guard, so the skip is a named, deliberate exception rather than a silent one. The
 *     name in {@link Gate.allowlistedTest} must still appear in a workflow.
 *   - `opt-out` — the suite runs (or fails) by default and this variable is how you *decline* it.
 *     Nothing needs to set it; that is the whole point of the pattern.
 *   - `ignored-by-default` — the test carries `#[ignore]`, so cargo reports it as not run. A
 *     visible non-run, unlike a skip.
 *   - `input` — names a path, a port or a URL the test uses when it is already running.
 *   - `tooling` — re-records a golden file rather than asserting against it.
 * @property {string} why What the variable does, and for a `gate`, where it is satisfied.
 * @property {string} [enablingValue] Required for `gate`: the value a workflow has to assign.
 * @property {string} [allowlistedTest] Required for `allowlisted-skip`: the test name a workflow
 *   guard enumerates as a tolerated skip.
 */

/** @type {Record<string, Gate>} */
const REGISTRY = {
  GO_RELAY_CONFORMANCE: {
    kind: "gate",
    enablingValue: "1",
    why:
      "The TypeScript relay client against a real `cadre-relay`. `=1` runs it; unset skips all of " +
      "it. Satisfied by ci.yml's `relay wire conformance` job, which is the entire subject of #245.",
  },
  CADRE_REQUIRE_PLUGINS: {
    kind: "gate",
    enablingValue: "1",
    why:
      "`=1` requires the private `plugins/` submodule (#740). Unset, a checkout without it builds " +
      "and tests with the plugin-dependent client tests left out and counted (`vite.config.ts`); " +
      "set, a missing `plugins/` fails the config and `pluginsMode.test.ts` asserts none were " +
      "skipped. Assigned by every workflow that runs `checkout-plugins`, so CI cannot skip them.",
  },
  CADRE_ARCHIVE_S3_TEST: {
    kind: "allowlisted-skip",
    allowlistedTest: "TestPresignedURLsRoundTripThroughRealObjectStorage",
    why:
      "`=1` runs the presigned-URL round trip against the dev stack's object store (Garage). Nothing sets it, so it " +
      "skips in CI - but `go-db`'s skip guard allowlists that test **by name**, and any other skip " +
      "in those suites is red. That named exception is the difference between this and #245.",
  },
  CADRE_GO_RELAY_BIN: {
    kind: "input",
    why:
      "A `cadre-relay` that is already built, for the TS conformance suite and the Rust " +
      "`live_relay` suites. Absent, each builds one with `go build`; it is a ~20s saving, not a gate.",
  },
  CADRE_PACKAGED_APP: {
    kind: "input",
    why: "Where `packaged.spec.ts` looks for the installed application, overriding the default path.",
  },
  CADRE_AUTHORED_SAVES_ARTIFACT: {
    kind: "input",
    why: "The private artifact directory emitted by the authored-saves native producer.",
  },
  CADRE_PHONE_RUNTIME_ARTIFACT: {
    kind: "input",
    why: "The private artifact directory emitted by the phone-runtime native producer.",
  },
  CADRE_REPLY_OWNER_FIXTURE: {
    kind: "input",
    why: "The private Windows reply-owner fixture directory used by the ignored integration test.",
  },
  LOCALAPPDATA: {
    kind: "input",
    why: "Windows' per-user install root, the default `packaged.spec.ts` resolves the app under.",
  },
  USERPROFILE: {
    kind: "input",
    why:
      "The home directory holding the authenticated `claude` config, read by `pty-live-sync.spec.ts` " +
      "so its real CLI can start. Tried before `HOME` because that suite runs on Windows too. Not a " +
      "gate: the suite's gate is the daemon's advertised adapters, asked over the wire, and absent " +
      "both variables it **throws** rather than skipping.",
  },
  HOME: {
    kind: "input",
    why: "The POSIX spelling of the above, and what `pty-live-sync.spec.ts` falls back to.",
  },
  CODEX_HOME: {
    kind: "input",
    why:
      "Where `live_codex_bypass.rs` copies the user's Codex provider and login from, falling back " +
      "to `~/.codex`. Not a gate: those tests are `#[ignore]`d and only run by hand.",
  },
  CADRE_OFFICIAL_RELAY_URL: {
    kind: "input",
    why:
      "The relay URL the client offers when none is configured. Has a compiled-in default, and " +
      "`officialRelay.test.ts` sets and restores it around its own cases.",
  },
  CADRE_ACP_LIVE: {
    kind: "opt-out",
    why:
      "`=require` turns `cadre-acp`'s live suite from availability-based skip into a failure when " +
      "no `gemini` can be spawned. Unset, the suite runs whenever one is present.",
  },
  CADRE_PTY_LIVE: {
    kind: "opt-out",
    why: "`=skip` declines the real-PTY suites. Unset, they run and fail if no vendor binary exists.",
  },
  CADRE_LIVE_RELAY: {
    kind: "opt-out",
    why:
      "`=skip` declines the Rust live-relay suites. Unset, they run and fail without a relay, which " +
      "is the pattern #245 holds up as the honest one. ci.yml's `crates` job builds the relay instead.",
  },
  CADRE_CLAUDE_PATH: {
    kind: "input",
    why: "A `claude` to drive instead of PATH's. vendor-drift.yml sets it to the CLI it installed.",
  },
  CADRE_CODEX_PATH: {
    kind: "input",
    why: "A `codex` to drive instead of PATH's. vendor-drift.yml sets it to the CLI it installed.",
  },
  CADRE_CODEX_SCHEMA_BLESS: {
    kind: "tooling",
    why: "`=1` rewrites the app-server schema snapshot instead of asserting against it.",
  },
  CADRE_RELAY_RECORD: {
    kind: "tooling",
    why: "Records a relay wire transcript for a vector file rather than checking one.",
  },
  CADRE_CONFIG_DIR: {
    kind: "input",
    why: "The daemon's config root. `cadre-archive`'s fence test saves, redirects and restores it.",
  },
  CADRE_TS_REPO: {
    kind: "ignored-by-default",
    why:
      "The checkout whose `packages/transport/dist` and `node_modules` `cadre-transport`'s interop " +
      "test drives. The test is `#[ignore]`d and panics rather than skips when it is unset, so " +
      "cargo reports it as ignored rather than as passing.",
  },
  CADRE_CORPUS: {
    kind: "ignored-by-default",
    why:
      "The root of Claude transcripts `cadre-adapter`'s `corpus_thread_replay` walks, replacing the " +
      "`~/.claude/projects` it defaults to. The whole test is `#[ignore]`d because CI has no such " +
      "directory, so cargo reports it as not run rather than as passing — and the variable is an " +
      "override for where to look, never the thing that decides whether it looks.",
  },
  CADRE_CODEX_CORPUS: {
    kind: "ignored-by-default",
    why:
      "The root of Codex rollouts `cadre-adapter`'s `corpus_codex_rollouts` walks, replacing the " +
      "`~/.codex/sessions` it defaults to: `CADRE_CORPUS`'s twin for Codex. The test is `#[ignore]`d " +
      "because CI has no person's Codex history, so cargo reports it as not run rather than as " +
      "passing -- and the variable says where to look, never whether to.",
  },
  CADRE_TRANSCRIPT: {
    kind: "ignored-by-default",
    why:
      "The `.jsonl` `cadre-adapter`'s `live_transcript_probe` tails to report what the real " +
      "`ClaudeTailAdapter` makes of it. A diagnostic rather than an assertion, `#[ignore]`d and " +
      "named as needing this in its own `#[ignore]` reason, so an unset variable is a visible " +
      "non-run.",
  },
  ANTHROPIC_AUTH_TOKEN: {
    kind: "ignored-by-default",
    why:
      "The bearer token `cadred`'s `live_provider_auth` suite stores in a provider profile and then " +
      "proves is what authenticated a real turn. The whole suite is `#[ignore]`d because it spends " +
      "real API calls against a real endpoint, so cargo reports it as not run rather than as passing; " +
      "absent the variable, the case returns early as well. No workflow assigns it and none should - " +
      "CI holds no vendor credential. `live_model_discovery` reads the same pair for the same reason " +
      "(#450): it asks the endpoint for its model list, which needs the endpoint's own credential.",
  },
  ANTHROPIC_BASE_URL: {
    kind: "ignored-by-default",
    why:
      "The endpoint that same profile points at, and the reason the suite can tell a profile apart " +
      "from the vendor's own login: whether an id works is a property of the endpoint, not the box. " +
      "Same `#[ignore]` and same absence of a workflow as ANTHROPIC_AUTH_TOKEN.",
  },
  OPENAI_API_KEY: {
    kind: "ignored-by-default",
    why:
      "The codex half of the same suite. Its first case proves app-server mode does not read " +
      "`~/.codex/auth.json` itself, so the key has to arrive through a profile; leaving it in this " +
      "environment would defeat that case rather than help it. Same `#[ignore]`, no workflow.",
  },
  CADRE_LIVE_PROVIDER_MODEL: {
    kind: "input",
    why:
      "Which model that suite asks for, overriding its `claude-fable-5` default - the one measured " +
      "to work against the dev proxy, where `claude-opus-4-8` and `sonnet` are both refused. A knob " +
      "for a run that is already happening, not a gate on whether it happens.",
  },
};

const NAME = "[A-Z][A-Z0-9_]{2,}";
const TS_TEST = /\.(test|spec)\.tsx?$/;
/** `process.env.NAME` and `process.env["NAME"]`. */
const TS_ENV = new RegExp(`process\\.env(?:\\.(${NAME})|\\[\\s*["'](${NAME})["']\\s*\\])`, "g");
/** `const { A, B } = process.env` — the destructuring form a read-site regex alone misses. */
const TS_DESTRUCTURE = /\{([^{}]*)\}\s*=\s*process\.env\b/g;
const RS_ENV = new RegExp(`env::var(?:_os)?\\(\\s*"(${NAME})"`, "g");
const GO_ENV = new RegExp(`os\\.(?:Getenv|LookupEnv)\\(\\s*"(${NAME})"`, "g");
const IS_NAME = new RegExp(`^${NAME}$`);

const SKIP_DIRS = new Set([
  "node_modules", "dist", "target", ".git", "screenshots", "test-results", "playwright-report",
]);

/** Every file under `dir` matching `keep`, skipping the directories a build leaves behind. */
function walk(dir, keep, found = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path, keep, found);
    } else if (keep(path)) {
      found.push(path);
    }
  }
  return found;
}

/** @type {string[]} */
const problems = [];

/** The three scanned scopes, each labelled so a pattern that stops matching is reported as such. */
const SCOPES = [
  {
    label: "TypeScript test files under packages/",
    files: walk(join(ROOT, "packages"), (path) => TS_TEST.test(path)),
    names: (source) => {
      /** @type {(string | undefined)[]} */
      const found = [];
      for (const match of source.matchAll(TS_ENV)) found.push(match[1] ?? match[2]);
      for (const match of source.matchAll(TS_DESTRUCTURE)) {
        for (const part of (match[1] ?? "").split(",")) {
          // `{ NAME }` and `{ NAME: alias }` both declare a read of NAME.
          const bare = part.split(":")[0]?.trim() ?? "";
          if (IS_NAME.test(bare)) found.push(bare);
        }
      }
      return found;
    },
  },
  {
    label: "Rust integration tests under crates/*/tests/",
    files: walk(join(ROOT, "crates"), (path) => /[\\/]tests[\\/].*\.rs$/.test(path)),
    names: (source) => [...source.matchAll(RS_ENV)].map((match) => match[1]),
  },
  {
    label: "Go test files under services/",
    files: walk(join(ROOT, "services"), (path) => path.endsWith("_test.go")),
    names: (source) => [...source.matchAll(GO_ENV)].map((match) => match[1]),
  },
];

/** name -> the test files that read it. */
/** @type {Map<string, string[]>} */
const read = new Map();
let scanned = 0;

for (const scope of SCOPES) {
  // A glob that matches nothing exits 0 and proves nothing, which is this check's own failure mode.
  if (scope.files.length === 0) {
    problems.push(`no files were scanned for "${scope.label}" - the root or the pattern is wrong`);
  }
  scanned += scope.files.length;
  for (const path of scope.files) {
    const where = relative(ROOT, path).replaceAll("\\", "/");
    for (const name of scope.names(readFileSync(path, "utf8"))) {
      if (name === undefined) continue;
      const seen = read.get(name) ?? [];
      if (!seen.includes(where)) seen.push(where);
      read.set(name, seen);
    }
  }
}

const workflowFiles = walk(join(ROOT, ".github", "workflows"), (path) => /\.ya?ml$/.test(path));
if (workflowFiles.length === 0) problems.push("no workflow files were found - .github/workflows moved");
const workflowSources = workflowFiles.map((path) => readFileSync(path, "utf8"));

/**
 * `NAME -> the values workflows assign it`, from comment-stripped lines only.
 *
 * A whole-line comment says nothing about what runs, and neither does a trailing one — this repo's
 * workflows explain gates in prose *as* `NAME=1`, which is precisely how a substring match came to
 * accept a comment as satisfaction. Both YAML (`NAME: value`) and shell (`NAME=value`,
 * `export NAME=value`) assignments count, because both really do set the variable for what follows.
 *
 * The `\s#` cut is a heuristic rather than a YAML parser: it would also cut a `#` inside a quoted
 * shell string on a `run:` line. That direction is safe — it can only make this check *stricter*,
 * never make an unsatisfied gate look satisfied.
 */
function assignmentsInWorkflows() {
  /** @type {Map<string, Set<string>>} */
  const assigned = new Map();
  const pattern = new RegExp(`(?:^|[\\s;&|(])(?:export\\s+)?(${NAME})\\s*(?::|=)\\s*(\\S+)`, "g");
  for (const source of workflowSources) {
    for (const raw of source.split(/\r?\n/)) {
      if (/^\s*#/.test(raw)) continue;
      const line = raw.replace(/\s#.*$/, "");
      for (const match of line.matchAll(pattern)) {
        const name = match[1];
        if (name === undefined) continue;
        const value = (match[2] ?? "").replace(/^['"]/, "").replace(/['"],?$/, "");
        const values = assigned.get(name) ?? new Set();
        values.add(value);
        assigned.set(name, values);
      }
    }
  }
  return assigned;
}

const assigned = assignmentsInWorkflows();
/** Comments included here on purpose: an `allowlisted-skip` is fenced *by* a guard's literal. */
const workflowText = workflowSources.join("\n");

for (const [name, files] of [...read].sort()) {
  const declared = REGISTRY[name];
  if (declared === undefined) {
    problems.push(
      `${name} is read by ${files.join(", ")} and is not declared in scripts/check-test-env-gates.mjs.\n` +
        `    If it decides whether those tests run, it needs a workflow that assigns it (kind "gate").\n` +
        `    If it is a path, a port or an opt-out, say so there - the declaration is the point.`,
    );
    continue;
  }
  if (declared.kind === "gate") {
    const values = assigned.get(name);
    if (values === undefined) {
      problems.push(
        `${name} gates ${files.join(", ")} and no workflow assigns it, so those tests run nowhere.\n` +
          `    Wire it into .github/workflows/, or invert the gate so the default is to run (kind "opt-out").\n` +
          `    A comment that merely mentions it does not count.`,
      );
    } else if (!values.has(String(declared.enablingValue))) {
      problems.push(
        `${name} gates ${files.join(", ")}, and the only value a workflow assigns it is ` +
          `${[...values].map((value) => `"${value}"`).join(", ")} - never its enabling value ` +
          `"${declared.enablingValue}".\n` +
          `    An assignment that cannot be resolved to that literal is not proof the suite runs.`,
      );
    }
  }
  if (declared.kind === "allowlisted-skip" && !workflowText.includes(String(declared.allowlistedTest))) {
    problems.push(
      `${name} gates ${files.join(", ")}, nothing sets it, and no workflow names ` +
        `${declared.allowlistedTest} as a tolerated skip any more.\n` +
        `    That fence is the only thing keeping this skip from being a silent one. Restore it, or run the suite.`,
    );
  }
}

// The other direction: a declaration outliving the code it describes is how this file becomes
// folklore. Every entry has to still be read by something in scope.
for (const name of Object.keys(REGISTRY)) {
  if (!read.has(name)) {
    problems.push(
      `${name} is declared in scripts/check-test-env-gates.mjs and no scanned test file reads it any more. Delete the entry.`,
    );
  }
}

if (problems.length > 0) {
  console.error(`environment gates in test files, ${problems.length} problem(s):\n`);
  for (const problem of problems) console.error(`  - ${problem}\n`);
  process.exit(1);
}

const gates = Object.values(REGISTRY).filter((gate) => gate.kind === "gate");
console.log(
  `env gates: ${read.size} variable(s) read by ${scanned} test file(s) across ${SCOPES.length} scanned ` +
    `scopes, all declared; ${gates.length} gate(s) assigned their enabling value by a workflow.`,
);
console.log(
  "Out of scope, by design: Rust unit tests inside a crate's src/, test-support helpers, and reads a " +
    "lexical scanner cannot see (aliases, computed keys, imported decisions). See this file's header.",
);
