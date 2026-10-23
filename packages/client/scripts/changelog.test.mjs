// The changelog parser's contract. Runs under plain `node --test` because the release workflow runs
// this module the same way: no bundler, no node_modules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { compareVersions, entriesBetween, entryFor, lintChangelog, parseChangelog } from "./changelog.mjs";

const SAMPLE = [
  "# Changelog",
  "",
  "Preamble with a [link](docs/install.md).",
  "",
  "## [Unreleased] — 0.3.0",
  "",
  "- not an entry",
  "",
  "## [0.2.10] — 2026-09-05",
  "",
  "Summary ten.",
  "",
  "### Fixed",
  "",
  "- a fix (#1)",
  "",
  "## [0.2.9] — 2026-09-05",
  "",
  "Summary nine.",
  "",
  "```sh",
  "## [9.9.9] — 2026-01-01 inside a fence is not a heading",
  "```",
  "",
  "## [0.1.14] — 2026-09-01",
  "",
  "Summary fourteen.",
  "",
].join("\r\n");

test("parses version entries, skipping the preamble, Unreleased and fenced lines", () => {
  const entries = parseChangelog(SAMPLE);
  assert.deepEqual(entries.map((e) => [e.version, e.date]), [
    ["0.2.10", "2026-09-05"],
    ["0.2.9", "2026-09-05"],
    ["0.1.14", "2026-09-01"],
  ]);
  assert.equal(entries[0].markdown, "Summary ten.\n\n### Fixed\n\n- a fix (#1)");
  assert.match(entries[1].markdown, /inside a fence/);
});

test("compares versions numerically, not as strings", () => {
  assert.equal(compareVersions("0.2.10", "0.2.9") > 0, true);
  assert.equal(compareVersions("0.2.9", "0.2.10") < 0, true);
  assert.equal(compareVersions("1.0.0", "0.99.99") > 0, true);
  assert.equal(compareVersions("0.2.9", "0.2.9"), 0);
});

test("entryFor finds one version; entriesBetween is (after, upTo], newest first", () => {
  const entries = parseChangelog(SAMPLE);
  assert.equal(entryFor(entries, "0.2.9")?.markdown.startsWith("Summary nine."), true);
  assert.equal(entryFor(entries, "0.2.8"), undefined);
  assert.deepEqual(entriesBetween(entries, "0.1.14", "0.2.10").map((e) => e.version), ["0.2.10", "0.2.9"]);
  assert.deepEqual(entriesBetween(entries, "0.2.9", "0.2.9").map((e) => e.version), []);
  assert.deepEqual(entriesBetween(entries, null, "0.2.9").map((e) => e.version), ["0.2.9", "0.1.14"]);
});

test("lint accepts the sample and names each kind of problem", () => {
  assert.deepEqual(lintChangelog(SAMPLE), []);
  const bad = [
    "## [0.2.3] - 2026-09-02", // hyphen, not an em dash
    "## [0.2.4] — 2026-09-02",
    "## [0.2.4] — 2026-09-02", // duplicate
    "## [0.2.5] — 2026-09-02", // not descending
    "## [0.2.1] — 2026-02-30", // impossible date
  ].join("\n");
  const problems = lintChangelog(bad);
  assert.equal(problems.length, 4, problems.join("\n"));
  assert.match(problems[0], /line 1: .*## \[MAJOR\.MINOR\.PATCH\] — YYYY-MM-DD/);
  assert.match(problems.join("\n"), /0\.2\.4 appears twice/);
  assert.match(problems.join("\n"), /0\.2\.5 .* not older than 0\.2\.4/);
  assert.match(problems.join("\n"), /2026-02-30 is not a date/);
});

import { renderMarkdownSubset } from "./changelog.mjs";

test("renders the subset the changelog uses", () => {
  const html = renderMarkdownSubset([
    "Summary with **bold**, _em_, `code` and a [link](https://example.com/a?b=1&c=2).",
    "Continued line.",
    "",
    "### Fixed",
    "",
    "- **One.** first",
    "  continued",
    "  - nested",
    "- two",
    "",
    "```sh",
    "echo <hi>",
    "```",
  ].join("\n"));
  assert.equal(html, [
    "<p>Summary with <strong>bold</strong>, <em>em</em>, <code>code</code> and a <a href=\"https://example.com/a?b=1&amp;c=2\" rel=\"noopener\">link</a>. Continued line.</p>",
    "<h3>Fixed</h3>",
    "<ul><li><strong>One.</strong> first continued<ul><li>nested</li></ul></li><li>two</li></ul>",
    "<pre><code>echo &lt;hi&gt;</code></pre>",
  ].join("\n"));
});

test("escapes raw HTML and drops links that are not http(s)", () => {
  assert.equal(
    renderMarkdownSubset("<script>x</script> [docs](docs/install.md) [js](javascript:alert(1))"),
    "<p>&lt;script&gt;x&lt;/script&gt; docs js</p>",
  );
});

test("does not format inside code spans", () => {
  assert.equal(renderMarkdownSubset("`**not bold**`"), "<p><code>**not bold**</code></p>");
});

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("./changelog-cli.mjs", import.meta.url));
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
const sampleFile = () => {
  const file = join(mkdtempSync(join(tmpdir(), "cadre-changelog-")), "CHANGELOG.md");
  writeFileSync(file, SAMPLE);
  return file;
};

test("cli notes prints one entry's body", () => {
  const r = cli("notes", "0.2.10", "--file", sampleFile());
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "Summary ten.\n\n### Fixed\n\n- a fix (#1)\n");
});

test("cli notes and check refuse a version with no entry, naming the heading to write", () => {
  for (const verb of ["notes", "check"]) {
    const r = cli(verb, "0.2.11", "--file", sampleFile());
    assert.equal(r.status, 1);
    assert.match(r.stderr, /## \[0\.2\.11\] — YYYY-MM-DD/);
  }
});

test("cli check passes a clean file and fails a malformed one", () => {
  assert.equal(cli("check", "0.2.9", "--file", sampleFile()).status, 0);
  const file = sampleFile();
  writeFileSync(file, `${SAMPLE}\n## [0.0.1] - 2020-01-01\n`);
  const r = cli("check", "0.2.9", "--file", file);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not "## \[MAJOR/);
});
