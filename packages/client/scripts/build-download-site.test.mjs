// packages/client/scripts/build-download-site.test.mjs
// The download-site builder end to end against a fake artifact tree: what `--changelog` adds, and
// that leaving it off builds exactly what it built before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  "--template", TEMPLATE, "--feed", f.feed, "--site-base", "https://site",
  ...(f.omitGitHubBase ? [] : ["--github-base", "https://gh/v0.2.23"]),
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

test("--artifact-base serves the installers and signed updates from the same public base", (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const artifacts = join(f.root, "artifacts");
  const assets = [
    ["windows-x86_64", "Gear.Cadre_0.2.23_x64-setup.exe", "Gear.Cadre_0.2.23_x64-setup.exe"],
    ["darwin-aarch64", "Gear Cadre.dmg", "Gear Cadre.app.tar.gz"],
    ["linux-x86_64", "Gear Cadre.AppImage", "Gear Cadre.AppImage"],
  ];
  const platforms = {};
  for (const [leg, installer, update] of assets) {
    mkdirSync(join(artifacts, leg), { recursive: true });
    writeFileSync(join(artifacts, leg, installer), "installer");
    if (update !== installer) writeFileSync(join(artifacts, leg, update), "updater");
    platforms[leg] = { signature: `signed-${leg}\n`, url: `https://private.example/${encodeURIComponent(update)}` };
  }
  writeFileSync(f.feed, JSON.stringify({ version: "0.2.23", notes: "release notes", platforms }));

  const base = "https://downloads.example/cadre/v0.2.23";
  const result = build({ ...f, omitGitHubBase: true }, "--artifact-base", base + "/");
  assert.equal(result.status, 0, result.stderr);
  const site = join(f.root, "site");
  const downloads = JSON.parse(readFileSync(join(site, "downloads.json"), "utf8"));
  const feed = JSON.parse(readFileSync(join(site, "latest.json"), "utf8"));
  assert.equal(feed.notes, "release notes");
  assert.equal(downloads.platforms.length, assets.length);
  for (const [leg, installer, update] of assets) {
    const download = downloads.platforms.find((platform) => platform.id === leg);
    assert.equal(download.url, `${base}/${encodeURIComponent(installer)}`);
    assert.equal(download.offsite, "downloads.example");
    assert.deepEqual(feed.platforms[leg], {
      signature: platforms[leg].signature,
      url: `${base}/${encodeURIComponent(update)}`,
    });
    assert.equal(existsSync(join(site, installer)), false);
    assert.equal(existsSync(join(site, update)), false);
  }
});

test("--artifact-base rejects insecure or ambiguous URLs before writing the site", (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  for (const base of [
    "/release/v0.2.23",
    "http://downloads.example/releases",
    "https:/releases/v0.2.23",
    "https:///releases/v0.2.23",
    "https://user:password@downloads.example/releases",
    "https://downloads.example/releases?channel=public",
    "https://downloads.example/releases#public",
    "https://downloads.example/releases?",
    "https://downloads.example/releases#",
  ]) {
    const result = build(f, "--artifact-base", base);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--artifact-base must be an absolute HTTPS URL/);
    assert.equal(existsSync(join(f.root, "site")), false);
  }
});

test("--no-mirror still uses GitHub when no public base is configured", (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const result = build(f, "--no-mirror");
  assert.equal(result.status, 0, result.stderr);
  const site = join(f.root, "site");
  const downloads = JSON.parse(readFileSync(join(site, "downloads.json"), "utf8"));
  const feed = JSON.parse(readFileSync(join(site, "latest.json"), "utf8"));
  const [download] = downloads.platforms;
  assert.equal(download.offsite, "GitHub");
  assert.equal(download.url, `https://gh/v0.2.23/${download.file}`);
  assert.equal(feed.platforms["windows-x86_64"].url, download.url);
  assert.equal(existsSync(join(site, download.file)), false);
});
