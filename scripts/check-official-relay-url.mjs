#!/usr/bin/env node
/**
 * The official relay URL is written in exactly one place: `packages/client/distribution.env`.
 *
 * It is compiled into every shipped desktop client (#748), and the product domain is still an
 * open decision (#753). A second copy - a literal in some workflow's `env:` - is how a domain
 * switch ships half-done: one build moves, another keeps the old name, and nothing notices
 * until users are split across two relays. So this fails on:
 *
 *   1. `distribution.env` not holding exactly one `CADRE_OFFICIAL_RELAY_URL=` line whose value
 *      is empty (a fork's build) or an absolute `https://` origin with no path, query or
 *      fragment - the shape `probeRelay` accepts and the sign-in screen displays;
 *   2. any workflow under `.github/workflows/` assigning `CADRE_OFFICIAL_RELAY_URL` a literal
 *      (`CADRE_OFFICIAL_RELAY_URL: https://...` or `CADRE_OFFICIAL_RELAY_URL=https://...`).
 *      Loading the file into `$GITHUB_ENV` is the one sanctioned way in.
 *
 * It does not check that the name resolves: that needs the network, and a check that needs the
 * network fails offline. `distribution.env` says so beside the value.
 *
 * Usage: `node scripts/check-official-relay-url.mjs` from the repository root. Exit 1 on any
 * finding.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const findings = [];
const distribution = "packages/client/distribution.env";

let text = "";
try {
  text = readFileSync(join(root, distribution), "utf8");
} catch (error) {
  findings.push(`${distribution} cannot be read (${error.code ?? error.message})`);
}
const lines = text
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line.startsWith("CADRE_OFFICIAL_RELAY_URL="));
if (text && lines.length !== 1) {
  findings.push(`${distribution} must set CADRE_OFFICIAL_RELAY_URL exactly once (found ${lines.length})`);
}
for (const line of lines) {
  const value = line.slice("CADRE_OFFICIAL_RELAY_URL=".length);
  if (value === "") continue;
  let url;
  try {
    url = new URL(value);
  } catch {
    findings.push(`${distribution}: ${JSON.stringify(value)} is not a URL`);
    continue;
  }
  if (url.protocol !== "https:") findings.push(`${distribution}: the official relay must be https://, got ${url.protocol}`);
  if (url.pathname !== "/" || url.search || url.hash || value.endsWith("/")) {
    findings.push(`${distribution}: ${JSON.stringify(value)} must be a bare origin (no path, query, fragment or trailing slash)`);
  }
}

const workflows = ".github/workflows";
const literal = /CADRE_OFFICIAL_RELAY_URL\s*[:=]\s*["']?[a-z]+:\/\//i;
for (const name of readdirSync(join(root, workflows))) {
  if (!/\.ya?ml$/.test(name)) continue;
  const lines = readFileSync(join(root, workflows, name), "utf8").split(/\r?\n/);
  lines.forEach((line, index) => {
    if (line.trim().startsWith("#")) return;
    if (literal.test(line)) {
      findings.push(
        `${workflows}/${name}:${index + 1} assigns CADRE_OFFICIAL_RELAY_URL a literal; load ${distribution} instead`,
      );
    }
  });
}

if (findings.length) {
  for (const finding of findings) console.error(`check-official-relay-url: ${finding}`);
  process.exit(1);
}
console.log(`check-official-relay-url: the official relay URL is set once, in ${distribution}`);
