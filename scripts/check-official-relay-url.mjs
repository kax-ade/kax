#!/usr/bin/env node
/**
 * The official relay URL is written in exactly one place in this repository:
 * `packages/client/distribution.env`.
 *
 * It is compiled into every shipped desktop client (#748), and the product domain is still an
 * open decision (#753). A second copy - a literal in some workflow's `env:` - is how a domain
 * switch ships half-done: one build moves, another keeps the old name, and nothing notices
 * until users are split across two relays. So this fails on:
 *
 *   1. `distribution.env` not holding exactly one `CADRE_OFFICIAL_RELAY_URL=` line whose value
 *      is empty (a fork's build) or an absolute `https://` origin with no path, query or
 *      fragment - the shape `probeRelay` accepts and the sign-in screen displays;
 *   2. any workflow under `.github/workflows/` **assigning** `CADRE_OFFICIAL_RELAY_URL`
 *      anything at all - a URL, a bare host, `""`, `${{ vars.X }}`, a block scalar. A step-level
 *      `env:` beats a value loaded through `$GITHUB_ENV`, so even an empty override silently
 *      blanks the option. Loading the file into `$GITHUB_ENV` is the one sanctioned way in, and
 *      it names the variable only inside a quoted grep pattern, which is not an assignment.
 *
 * What it cannot see: the releases repository's `release.yml`, which builds the published
 * installers from a checkout of this one. `distribution.env` says what that workflow still owes.
 * Nor does it check that the name resolves: that needs the network, and a check that needs the
 * network fails offline.
 *
 * Usage: `node scripts/check-official-relay-url.mjs` from the repository root. Exit 1 on any
 * finding. Tests: scripts/check-official-relay-url.test.mjs.
 */
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const DISTRIBUTION = "packages/client/distribution.env";
export const WORKFLOWS = ".github/workflows";
const KEY = "CADRE_OFFICIAL_RELAY_URL";

/** Findings for the text of `distribution.env`. */
export function checkDistribution(text) {
  const findings = [];
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`${KEY}=`));
  if (lines.length !== 1) {
    findings.push(`${DISTRIBUTION} must set ${KEY} exactly once (found ${lines.length})`);
  }
  for (const line of lines) {
    const value = line.slice(KEY.length + 1);
    if (value === "") continue;
    let url;
    try {
      url = new URL(value);
    } catch {
      findings.push(`${DISTRIBUTION}: ${JSON.stringify(value)} is not a URL`);
      continue;
    }
    if (url.protocol !== "https:") {
      findings.push(`${DISTRIBUTION}: the official relay must be https://, got ${url.protocol}`);
    }
    if (url.pathname !== "/" || url.search || url.hash || value.endsWith("/")) {
      findings.push(
        `${DISTRIBUTION}: ${JSON.stringify(value)} must be a bare origin (no path, query, fragment or trailing slash)`,
      );
    }
  }
  return findings;
}

// The key as a YAML mapping key or a shell assignment: preceded by the start of the line,
// whitespace, a quote, `{` or `,`, optionally quoted itself, then `:` or `=`. The load step's
// `grep -E '^CADRE_OFFICIAL_RELAY_URL='` is preceded by `^`, so it is not one.
const ASSIGNMENT = new RegExp(`(^|[\\s"'{,])${KEY}["']?\\s*[:=]`);

/** Strip a `#` comment that is not inside quotes - enough for workflow YAML and shell lines. */
function uncommented(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/** Findings for one workflow file's text. */
export function checkWorkflow(name, text) {
  const findings = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (ASSIGNMENT.test(uncommented(line))) {
      findings.push(`${WORKFLOWS}/${name}:${index + 1} assigns ${KEY}; load ${DISTRIBUTION} instead`);
    }
  });
  return findings;
}

export function check(root) {
  const findings = [];
  let text;
  try {
    text = readFileSync(join(root, DISTRIBUTION), "utf8");
  } catch (error) {
    return [`${DISTRIBUTION} cannot be read (${error.code ?? error.message})`];
  }
  findings.push(...checkDistribution(text));
  for (const name of readdirSync(join(root, WORKFLOWS))) {
    if (!/\.ya?ml$/.test(name)) continue;
    findings.push(...checkWorkflow(name, readFileSync(join(root, WORKFLOWS, name), "utf8")));
  }
  return findings;
}

if (process.argv[1] && existsSync(process.argv[1]) &&
    realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  const findings = check(process.cwd());
  if (findings.length) {
    for (const finding of findings) console.error(`check-official-relay-url: ${finding}`);
    process.exit(1);
  }
  console.log(`check-official-relay-url: the official relay URL is set once, in ${DISTRIBUTION}`);
}
