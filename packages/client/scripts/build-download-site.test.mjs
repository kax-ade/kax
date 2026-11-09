// packages/client/scripts/build-download-site.test.mjs
// The download-site builder end to end against a fake artifact tree: what `--changelog` adds, and
// that leaving it off builds exactly what it built before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./build-download-site.mjs", import.meta.url));
const TEMPLATE = fileURLToPath(new URL("../../../deploy/download-site", import.meta.url));

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cadre-site-"));
  const dir = join(root, "artifacts", "windows-x86_64");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "Gear.Cadre_0.2.23_x64-setup.exe"), "x");
  const feed = join(root, "feed.json");
  writeFileSync(feed, JSON.stringify({ version: "0.2.23", notes: "", platforms: {
    "windows-x86_64": { signature: "s", url: "https://gh/v0.2.23/Gear.Cadre_0.2.23_x64-setup.exe" },
  } }));
  const changelog = join(root, "CHANGELOG.md");
  writeFileSync(changelog, "# Changelog\n\n## [0.2.23] — 2026-10-30\n\nNew <b>thing</b>.\n\n## [0.2.22] — 2026-10-15\n\nOld.\n");
  return { root, feed, changelog };
}

const build = (f, ...extra) => spawnSync(process.execPath, [SCRIPT,
  "--version", "0.2.23", "--dir", join(f.root, "artifacts"), "--out", join(f.root, "site"),
  "--template", TEMPLATE, "--feed", f.feed, "--site-base", "https://site", "--github-base", "https://gh/v0.2.23",
  ...extra], { encoding: "utf8" });

test("--changelog puts the current entry in downloads.json and writes changelog.html", () => {
  const f = fixture();
  const r = build(f, "--changelog", f.changelog);
  assert.equal(r.status, 0, r.stderr);
  const downloads = JSON.parse(readFileSync(join(f.root, "site", "downloads.json"), "utf8"));
  assert.equal(downloads.notesHtml, "<p>New &lt;b&gt;thing&lt;/b&gt;.</p>");
  const page = readFileSync(join(f.root, "site", "changelog.html"), "utf8");
  assert.match(page, /id="v0\.2\.23"/);
  assert.match(page, /id="v0\.2\.22"/);
  assert.doesNotMatch(page, /<!-- CHANGELOG -->/);
});

test("--changelog without an entry for --version fails before writing a page that lies", () => {
  const f = fixture();
  writeFileSync(f.changelog, "# Changelog\n\n## [0.2.22] — 2026-10-15\n\nOld.\n");
  const r = build(f, "--changelog", f.changelog);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no entry for 0\.2\.23/);
  // Checked before the output directory is wiped and rebuilt, so a refusal leaves no half-written site.
  assert.equal(existsSync(join(f.root, "site")), false);
});

test("--changelog with no usable value fails instead of building without one", () => {
  for (const extra of [["--changelog"], ["--changelog", "--no-mirror"]]) {
    const f = fixture();
    const r = build(f, ...extra);
    assert.equal(r.status, 1, extra.join(" "));
    assert.match(r.stderr, /missing value for --changelog/);
    assert.equal(existsSync(join(f.root, "site")), false);
  }
});

test("changelog text containing $& reaches changelog.html literally", () => {
  const f = fixture();
  writeFileSync(f.changelog, "# Changelog\n\n## [0.2.23] — 2026-10-30\n\nCosts $& and $1 and $`.\n");
  const r = build(f, "--changelog", f.changelog);
  assert.equal(r.status, 0, r.stderr);
  const page = readFileSync(join(f.root, "site", "changelog.html"), "utf8");
  assert.ok(page.includes("Costs $&amp; and $1 and $`."), "replacement patterns must not be expanded");
});

test("both pages scroll wide code and wrap long words; changelog.html has its own description", () => {
  const index = readFileSync(join(TEMPLATE, "index.html"), "utf8");
  const page = readFileSync(join(TEMPLATE, "changelog.html"), "utf8");
  for (const html of [index, page]) {
    assert.match(html, /\.entry pre, \.notes pre \{ overflow-x: auto; max-width: 100%; \}/);
    assert.match(html, /\.entry, \.notes \{ overflow-wrap: anywhere; \}/);
  }
  const desc = (h) => h.match(/<meta name="description" content="([^"]*)"/)?.[1];
  assert.equal(desc(page), "What changed in each Gear Cadre release.");
  assert.notEqual(desc(page), desc(index));
});

test("without --changelog the site is what it always was", () => {
  const f = fixture();
  assert.equal(build(f).status, 0);
  const downloads = JSON.parse(readFileSync(join(f.root, "site", "downloads.json"), "utf8"));
  assert.equal("notesHtml" in downloads, false);
  assert.equal(existsSync(join(f.root, "site", "changelog.html")), false);
});
