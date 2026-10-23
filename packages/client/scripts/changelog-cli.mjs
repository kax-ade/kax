#!/usr/bin/env node
// packages/client/scripts/changelog-cli.mjs
//
//   node changelog-cli.mjs notes <version> [--file CHANGELOG.md]   print that version's entry
//   node changelog-cli.mjs check [version] [--file CHANGELOG.md]   lint, and require an entry
//
// `check` with no version reads `tauri.conf.json`'s: between releases the tree carries the last
// released version, which must already have an entry, so CI can run this on every commit. The
// release workflow passes the version it is about to publish, and refuses to publish without one.
// Node built-ins only -- see `changelog.mjs` for why.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { entryFor, isVersion, lintChangelog, parseChangelog } from "./changelog.mjs";

const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(`--${name}`);
  if (at === -1) return undefined;
  const [, value] = args.splice(at, 2);
  return value;
};
const file = flag("file") ?? fileURLToPath(new URL("../../../CHANGELOG.md", import.meta.url));
const [verb, given] = args;
const fail = (message) => {
  process.stderr.write(`${message}\n`);
  process.exit(1);
};

const version = given
  ?? JSON.parse(readFileSync(fileURLToPath(new URL("../src-tauri/tauri.conf.json", import.meta.url)), "utf8")).version;
if (!isVersion(version)) fail(`"${version}" is not MAJOR.MINOR.PATCH`);

const text = readFileSync(file, "utf8");
const missing = () =>
  fail(`${file} has no entry for ${version}. Add one before publishing it:\n\n## [${version}] — YYYY-MM-DD\n`);

if (verb === "notes") {
  const entry = entryFor(parseChangelog(text), version);
  if (!entry) missing();
  process.stdout.write(`${entry.markdown}\n`);
} else if (verb === "check") {
  const problems = lintChangelog(text);
  if (problems.length > 0) fail(`${file}:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  if (!entryFor(parseChangelog(text), version)) missing();
  process.stdout.write(`${file}: ${parseChangelog(text).length} entries, ${version} present\n`);
} else {
  fail("usage: changelog-cli.mjs notes <version> | check [version] [--file CHANGELOG.md]");
}
