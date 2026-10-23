// The changelog parser's contract. Runs under plain `node --test` because the release workflow runs
// this module the same way: no bundler, no node_modules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareVersions,
  entriesBetween,
  entryFor,
  isVersion,
  lintChangelog,
  parseChangelog,
  renderMarkdownSubset,
} from "./changelog.mjs";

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
  // Each entry has a body, so the only problems are the ones named beside its heading.
  const bad = [
    "## [0.2.3] - 2026-09-02", // hyphen, not an em dash
    "## [0.2.4] — 2026-09-02",
    "notes",
    "## [0.2.4] — 2026-09-02", // duplicate
    "notes",
    "## [0.2.5] — 2026-09-02", // not descending
    "notes",
    "## [0.2.1] — 2026-02-30", // impossible date
    "notes",
  ].join("\n");
  const problems = lintChangelog(bad);
  assert.equal(problems.length, 4, problems.join("\n"));
  assert.match(problems[0], /line 1: .*## \[MAJOR\.MINOR\.PATCH\] — YYYY-MM-DD/);
  assert.match(problems.join("\n"), /0\.2\.4 appears twice/);
  assert.match(problems.join("\n"), /0\.2\.5 .* not older than 0\.2\.4/);
  assert.match(problems.join("\n"), /2026-02-30 is not a date/);
});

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

test("cli refuses surplus arguments instead of ignoring them", () => {
  for (const verb of ["notes", "check"]) {
    const r = cli(verb, "0.2.9", "0.2.10", "--file", sampleFile());
    assert.equal(r.status, 1, `${verb} accepted a second version`);
    assert.match(r.stderr, /usage/);
  }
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

test("cli accepts --file=path, and reports a missing value or file in one line", () => {
  const ok = cli("notes", "0.2.9", `--file=${sampleFile()}`);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^Summary nine\./);

  const noValue = cli("check", "0.2.9", "--file");
  assert.equal(noValue.status, 1);
  assert.match(noValue.stderr, /usage/);

  const missing = cli("check", "0.2.9", "--file", join(tmpdir(), "cadre-changelog-does-not-exist.md"));
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^cannot read .*does-not-exist\.md/);
  assert.equal(missing.stderr.trim().split("\n").length, 1, missing.stderr);
});

test("cli notes without a version prints usage instead of guessing", () => {
  const r = cli("notes", "--file", sampleFile());
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage/);
});

// ---- link integrity -------------------------------------------------------------------------

test("a link's URL is inserted untouched; only its label is formatted", () => {
  assert.equal(
    renderMarkdownSubset("[x](https://a.com/_b_)"),
    '<p><a href="https://a.com/_b_" rel="noopener">x</a></p>',
  );
  assert.equal(
    renderMarkdownSubset("[x](https://a.com/**b**)"),
    '<p><a href="https://a.com/**b**" rel="noopener">x</a></p>',
  );
  assert.equal(
    renderMarkdownSubset("[a](https://a.com/_x_) and [b](https://b.com/_y_)"),
    '<p><a href="https://a.com/_x_" rel="noopener">a</a> and <a href="https://b.com/_y_" rel="noopener">b</a></p>',
  );
  assert.equal(
    renderMarkdownSubset("**[x](https://a.com/**)**"),
    '<p><strong><a href="https://a.com/**" rel="noopener">x</a></strong></p>',
  );
  assert.equal(
    renderMarkdownSubset("[**bold** label](https://a.com)"),
    '<p><a href="https://a.com" rel="noopener"><strong>bold</strong> label</a></p>',
  );
});

test("snake_case and dunder names stay unformatted", () => {
  assert.equal(renderMarkdownSubset("snake_case_name and __init__"), "<p>snake_case_name and __init__</p>");
});

test("a double quote inside a URL is escaped", () => {
  assert.equal(
    renderMarkdownSubset('[x](https://a.com/a"b)'),
    '<p><a href="https://a.com/a&quot;b" rel="noopener">x</a></p>',
  );
});

test("a link URL may hold one balanced pair of parentheses", () => {
  assert.equal(
    renderMarkdownSubset("[w](https://en.wikipedia.org/wiki/Foo_(bar))"),
    '<p><a href="https://en.wikipedia.org/wiki/Foo_(bar)" rel="noopener">w</a></p>',
  );
});

// ---- fences ---------------------------------------------------------------------------------

test("lint reports a code fence that is never closed", () => {
  const problems = lintChangelog("## [1.0.0] — 2026-01-01\n\ntext\n\n```sh\nnever closed\n\n## [0.9.0] — 2026-01-01\n");
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /line 5: code fence opened here is never closed/);
});

test("a fence closes only with its own marker; indented-by-4 lines are not fences", () => {
  const mixed = "```\n~~~\n## [1.0.0] — 2026-01-01\n```\n## [0.9.0] — 2026-01-01\nx";
  assert.deepEqual(parseChangelog(mixed).map((e) => e.version), ["0.9.0"]);
  assert.deepEqual(lintChangelog(mixed), []);

  const indented = "    ```\n## [1.0.0] — 2026-01-01\nbody";
  assert.deepEqual(parseChangelog(indented).map((e) => e.version), ["1.0.0"]);
  assert.deepEqual(lintChangelog(indented), []);

  assert.equal(renderMarkdownSubset("~~~\na\n```\nb\n~~~\n\nafter"), "<pre><code>a\n```\nb</code></pre>\n<p>after</p>");
});

// ---- headings -------------------------------------------------------------------------------

test("lint flags headings that look like versions but do not parse", () => {
  for (const heading of ["## 0.2.23 — 2026-10-23", "##  [0.1.0] — 2026-10-23", "## [0.02.1] — 2026-01-01"]) {
    const problems = lintChangelog(heading);
    assert.equal(problems.length, 1, `${heading}: ${problems.join("\n")}`);
    assert.match(problems[0], /not "## \[MAJOR\.MINOR\.PATCH\]/);
  }
});

test("lint flags stray version headings at any level or indent", () => {
  const cases = [
    "## [1.0.0] — 2026-01-01\na\n ## [0.9.0] — 2026-01-01\nb",
    "## [1.0.0] — 2026-01-01\na\n### [0.9.0] — 2026-01-01\nb",
    "## [1.0.0] — 2026-01-01\na\n# [0.9.0] — 2026-01-01\nb",
    "## [1.0.0] — 2026-01-01\na\n## v0.9.0 — 2026-01-01\nb",
  ];
  for (const text of cases) {
    const problems = lintChangelog(text);
    assert.equal(problems.length, 1, `${JSON.stringify(text)}: ${problems.join("\n")}`);
    assert.match(problems[0], /line 3: /);
  }
});

test("emphasis around a whole link renders, and never reaches into the href", () => {
  assert.equal(
    renderMarkdownSubset("**[x](https://a.com)**"),
    '<p><strong><a href="https://a.com" rel="noopener">x</a></strong></p>',
  );
  assert.equal(
    renderMarkdownSubset("_see [x](https://a.com)_"),
    '<p><em>see <a href="https://a.com" rel="noopener">x</a></em></p>',
  );
  assert.equal(
    renderMarkdownSubset("_see [x](https://a.com/_b_)_ and _c_"),
    '<p><em>see <a href="https://a.com/_b_" rel="noopener">x</a></em> and <em>c</em></p>',
  );
});

test("a leading BOM does not hide the first entry", () => {
  const text = "﻿## [1.0.0] — 2026-01-01\nbody";
  assert.deepEqual(parseChangelog(text).map((e) => e.version), ["1.0.0"]);
  assert.deepEqual(lintChangelog(text), []);
});

test("versions with leading zeros or a fourth part are not versions", () => {
  assert.equal(isVersion("0.2.9"), true);
  assert.equal(isVersion("0.02.1"), false);
  assert.equal(isVersion("0.2.9.1"), false);
  assert.deepEqual(parseChangelog("## [0.02.1] — 2026-01-01\nx"), []);
  const entries = parseChangelog(SAMPLE);
  assert.equal(entryFor(entries, "0.2.9.1"), undefined);
  assert.equal(compareVersions("0.2.9.1", "0.2.9") > 0, true);
});

// ---------------------------------------------------------------------------------------------
// The real file. What the release workflow, the download site and the app all read.
// ---------------------------------------------------------------------------------------------

const REAL = readFileSync(fileURLToPath(new URL("../../../CHANGELOG.md", import.meta.url)), "utf8");
/** Every version ever published to gear-cadre-releases, from `gh release list`. 0.2.6 and 0.2.14 never were. */
const PUBLISHED = [
  ...Array.from({ length: 7 }, (_, i) => `0.1.${14 + i}`),
  ...Array.from({ length: 22 }, (_, i) => `0.2.${i + 1}`).filter((v) => v !== "0.2.6" && v !== "0.2.14"),
];

test("the real CHANGELOG.md lints clean and has an entry for every published version", () => {
  assert.deepEqual(lintChangelog(REAL), []);
  const entries = parseChangelog(REAL);
  for (const v of PUBLISHED) assert.ok(entryFor(entries, v), `no entry for ${v}`);
  for (const e of entries) assert.ok(e.markdown.length > 0, `${e.version} is empty`);
});

test("the real CHANGELOG.md renders without leaking markup", () => {
  for (const e of parseChangelog(REAL)) {
    const html = renderMarkdownSubset(e.markdown);
    assert.doesNotMatch(html, /<(?!\/?(p|h[1-6]|ul|li|strong|em|code|pre|a)[ >])/, e.version);
  }
});

test("lint refuses an entry with no notes, which would publish blank release notes", () => {
  const problems = lintChangelog("## [1.2.3] — 2026-10-23\n\n## [1.2.2] — 2026-10-01\n\n- Previous notes.\n");
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /line 1: 1\.2\.3 has no notes/);
});

test("lint refuses a level-two heading inside the entries, which would cut the entry above it short", () => {
  const problems = lintChangelog("## [Unreleased]\n\n## [1.2.3] — 2026-10-23\n\nIntro.\n\n## Fixed\n\n- A fix.\n\n## [1.2.2] — 2026-10-01\n\nOlder.\n");
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /line 7: "## Fixed" ends 1\.2\.3's entry.*### Fixed/);
});
