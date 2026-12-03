// Tests for scripts/check-doc-links.mjs. Run with `node --test scripts/`.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { anchorsOf, checkFiles, linksOf, slugify } from "./check-doc-links.mjs";

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), "doc-links-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), body);
  }
  return root;
}

test("slugs match GitHub's for the headings this repo actually uses", () => {
  assert.equal(slugify("5a. Building an installer"), "5a-building-an-installer");
  assert.equal(slugify("The CLI"), "the-cli");
  assert.equal(slugify("Where it is declared"), "where-it-is-declared");
  assert.equal(slugify("Status & roadmap"), "status--roadmap");
  assert.equal(slugify("snake_case stays"), "snake_case-stays");
  const anchors = anchorsOf("# A `code` heading\n## Twice\n## Twice\n<a id=\"custom\"></a>\n");
  assert.deepEqual([...anchors].sort(), ["a-code-heading", "custom", "twice", "twice-1"]);
});

test("links inside code are not links", () => {
  const links = linksOf("see [x](real.md)\n```sh\n[y](fake.md)\n```\nand `[z](inline.md)`\n");
  assert.deepEqual(links.map((l) => l.target), ["real.md"]);
});

test("CRLF and LF Markdown have the same anchors and link line numbers", () => {
  const source = "# Getting started\n\n```md\n# Example heading\n```\n\n[Guide](guide.md)\n";
  const windows = source.replaceAll("\n", "\r\n");
  assert.deepEqual([...anchorsOf(windows)], ["getting-started"]);
  assert.deepEqual(anchorsOf(windows), anchorsOf(source));
  assert.deepEqual(linksOf(windows), [{ line: 7, target: "guide.md" }]);
});

test("a missing file, a missing anchor, and a repo URL to a deleted path all fail", () => {
  const root = fixture({
    "README.md": [
      "[ok](docs/guide.md#getting-started)",
      "[gone](docs/deleted.md)",
      "[bad anchor](docs/guide.md#no-such-heading)",
      "[self](#readme-heading)",
      "[repo url](https://github.com/AlayaGear/gear-cadre/blob/main/docs/nope.md)",
      "[current repo url](https://github.com/DASHUIBOJI/gear-cadre/blob/main/docs/nope.md)",
      "[earlier repo url](https://github.com/Gear-for-games/gear-cadre/blob/main/docs/nope.md)",
      "[external](https://example.com/whatever)",
      "[issue](https://github.com/AlayaGear/gear-cadre/issues/1)",
      "# README heading",
    ].join("\n"),
    "docs/guide.md": "# Getting started\n[up](../README.md#readme-heading)\n[dir](../docs)\n",
  });
  const findings = checkFiles(root, ["README.md", "docs/guide.md"], []);
  assert.deepEqual(
    findings.map((f) => [f.file, f.target]),
    [
      ["README.md", "docs/deleted.md"],
      ["README.md", "docs/guide.md#no-such-heading"],
      ["README.md", "https://github.com/AlayaGear/gear-cadre/blob/main/docs/nope.md"],
      ["README.md", "https://github.com/DASHUIBOJI/gear-cadre/blob/main/docs/nope.md"],
      ["README.md", "https://github.com/Gear-for-games/gear-cadre/blob/main/docs/nope.md"],
    ],
  );
});

test("history directories are not a source of findings, and exceptions are per link", () => {
  const root = fixture({
    "docs/superpowers/specs/old.md": "[was true then](../../../packages/daemon/src/x.ts)\n",
    "docs/a.md": "[known](missing.md)\n[unknown](also-missing.md)\n",
  });
  const findings = checkFiles(
    root,
    ["docs/superpowers/specs/old.md", "docs/a.md"],
    [["docs/a.md", "missing.md", "fixture"]],
  );
  assert.deepEqual(findings.map((f) => f.target), ["also-missing.md"]);
});

test("a destination with balanced parentheses is read whole", () => {
  assert.deepEqual(
    linksOf("[a](missing(copy).md) and [b](<has space.md>) and [c](x.md#y \"title\")").map((l) => l.target),
    ["missing(copy).md", "has space.md", "x.md#y"],
  );
});

test("Setext headings define anchors; list items and table rows above a rule do not", () => {
  const anchors = anchorsOf("Hello world\n===========\n\nSecond one\n---\n\n- a list item\n---\n");
  assert.ok(anchors.has("hello-world"));
  assert.ok(anchors.has("second-one"));
  assert.ok(!anchors.has("a-list-item"));
});

test("only main is read as a repo path, and an untracked file does not satisfy a link", () => {
  const root = fixture({
    "README.md": [
      "[other branch](https://github.com/AlayaGear/gear-cadre/blob/some-branch/not-here.md)",
      "[untracked](local-notes.md)",
      "[tracked dir](docs)",
    ].join("\n"),
    "local-notes.md": "exists on disk, but git does not track it\n",
    "docs/a.md": "# A\n",
  });
  const findings = checkFiles(root, ["README.md"], [], ["README.md", "docs/a.md"]);
  assert.deepEqual(findings.map((f) => f.target), ["local-notes.md"]);
});
