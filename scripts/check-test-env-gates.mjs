#!/usr/bin/env node
/**
 * Every environment variable a test file reads is declared here, or this fails.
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
 * Both were found by **audit**. An audit is not a mechanism, so this is the mechanism: a gate that
 * is not in {@link REGISTRY} fails this check, and a gate declared `runsOnlyWhenSet` fails it unless
 * a workflow actually sets the variable. Adding a suite nothing runs is therefore no longer
 * something that can happen quietly — it takes an entry here, which a diff shows.
 *
 * # What it does not claim
 *
 * It cannot tell a *gate* from an ordinary input by reading the source: `CADRE_GO_RELAY_BIN` names a
 * binary and `GO_RELAY_CONFORMANCE` decides whether eleven tests exist, and both are
 * `process.env.NAME`. So the classification is declared rather than inferred, and the value is in
 * having to declare it. What is mechanical is the part that rots: an undeclared name, a declaration
 * for a file that no longer reads it, and an opt-in gate no workflow satisfies.
 *
 * Scope is the two places gated suites live, stated rather than universal:
 *
 *   - TypeScript test files under `packages/` (`*.test.ts`, `*.spec.ts`, and the `tsx` forms).
 *   - Rust **integration** tests, `crates/<crate>/tests/`. Unit tests inside `src` share their file
 *     with production code, where an `env::var` is usually configuration rather than a gate; every
 *     live/gated Rust suite in this repo is an integration test.
 *
 * Run it: `pnpm check:env-gates`, or the `node` job's step of the same name.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

/**
 * @typedef {object} Gate
 * @property {"gate" | "opt-out" | "ignored-by-default" | "input" | "tooling"} kind
 *   - `gate` — its value decides whether the tests run at all. Must be satisfied by a workflow.
 *   - `opt-out` — the suite runs (or fails) by default and this variable is how you *decline* it.
 *     Nothing needs to set it; that is the whole point of the pattern.
 *   - `ignored-by-default` — the test carries `#[ignore]`, so cargo reports it as not run. A
 *     visible non-run, unlike a skip.
 *   - `input` — names a path, a port or a URL the test uses when it is already running.
 *   - `tooling` — re-records a golden file rather than asserting against it.
 * @property {string} why What the variable does, and for a `gate`, where it is satisfied.
 */

/** @type {Record<string, Gate>} */
const REGISTRY = {
  GO_RELAY_CONFORMANCE: {
    kind: "gate",
    why:
      "The TypeScript relay client against a real `cadre-relay`. `=1` runs it; unset skips all of " +
      "it. Satisfied by ci.yml's `relay wire conformance` job, which is the entire subject of #245.",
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
  LOCALAPPDATA: {
    kind: "input",
    why: "Windows' per-user install root, the default `packaged.spec.ts` resolves the app under.",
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
  CADRE_CLAUDE_LIVE: {
    kind: "opt-out",
    why: "`=skip` declines `cadre-claude-sdk`'s live suite. Unset, it runs and fails without `claude`.",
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
};

/** Where a variable counts as *satisfied*: an env block or a command line in a workflow. */
const WORKFLOWS = join(ROOT, ".github", "workflows");

const TS_TEST = /\.(test|spec)\.tsx?$/;
const TS_ENV = /process\.env(?:\.([A-Z][A-Z0-9_]{2,})|\[\s*["']([A-Z][A-Z0-9_]{2,})["']\s*\])/g;
const RS_ENV = /env::var(?:_os)?\(\s*"([A-Z][A-Z0-9_]{2,})"/g;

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
      if (["node_modules", "dist", "target", ".git", "screenshots", "test-results"].includes(entry.name)) continue;
      walk(path, keep, found);
    } else if (keep(path)) {
      found.push(path);
    }
  }
  return found;
}

const testFiles = [
  ...walk(join(ROOT, "packages"), (path) => TS_TEST.test(path)).map((path) => ({ path, pattern: TS_ENV })),
  // `crates/<crate>/tests/**` only — see the scope note above.
  ...walk(join(ROOT, "crates"), (path) => /[\\/]tests[\\/].*\.rs$/.test(path)).map((path) => ({ path, pattern: RS_ENV })),
];

/** name -> the test files that read it. */
/** @type {Map<string, string[]>} */
const read = new Map();
for (const { path, pattern } of testFiles) {
  const source = readFileSync(path, "utf8");
  for (const match of source.matchAll(pattern)) {
    const name = match[1] ?? match[2];
    if (name === undefined) continue;
    const where = relative(ROOT, path).replaceAll("\\", "/");
    const seen = read.get(name) ?? [];
    if (!seen.includes(where)) seen.push(where);
    read.set(name, seen);
  }
}

const workflowText = walk(WORKFLOWS, (path) => /\.ya?ml$/.test(path))
  .map((path) => readFileSync(path, "utf8"))
  .join("\n");

/** @type {string[]} */
const problems = [];

for (const [name, files] of [...read].sort()) {
  const declared = REGISTRY[name];
  if (declared === undefined) {
    problems.push(
      `${name} is read by ${files.join(", ")} and is not declared in scripts/check-test-env-gates.mjs.\n` +
        `  If it decides whether those tests run, it needs a workflow that sets it (kind "gate").\n` +
        `  If it is a path, a port or an opt-out, say so there - the declaration is the point.`,
    );
    continue;
  }
  if (declared.kind === "gate" && !workflowText.includes(name)) {
    problems.push(
      `${name} gates ${files.join(", ")} and no workflow sets it, so those tests run nowhere.\n` +
        `  Wire it into .github/workflows/, or invert the gate so the default is to run (kind "opt-out").`,
    );
  }
}

// The other direction: a declaration outliving the code it describes is how this file becomes
// folklore. Every entry has to still be read by something in scope.
for (const name of Object.keys(REGISTRY)) {
  if (!read.has(name)) {
    problems.push(
      `${name} is declared in scripts/check-test-env-gates.mjs and no test file reads it any more. Delete the entry.`,
    );
  }
}

if (testFiles.length === 0) {
  // A glob that matches nothing exits 0 and proves nothing; this check would then be the very
  // thing it guards against.
  problems.push("no test files were scanned at all - the roots or the patterns above are wrong");
}

if (problems.length > 0) {
  console.error(`environment gates in test files, ${problems.length} problem(s):\n`);
  for (const problem of problems) console.error(`  - ${problem}\n`);
  process.exit(1);
}

console.log(
  `env gates: ${read.size} variable(s) read by ${testFiles.length} test file(s), all declared; ` +
    `${Object.values(REGISTRY).filter((gate) => gate.kind === "gate").length} gate(s) satisfied by a workflow.`,
);
