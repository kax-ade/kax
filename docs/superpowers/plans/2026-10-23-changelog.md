# Changelog Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One hand-written `CHANGELOG.md` with an entry per published version (backfilled 0.1.14 – 0.2.22), shown on GitHub releases, the download site, and in the desktop app (first launch after an update + Settings › About).

**Architecture:** A dependency-free ES module (`packages/client/scripts/changelog.mjs`) parses the file and renders a Markdown subset to escaped HTML; a CLI beside it (`changelog-cli.mjs`) checks the file and prints one entry. The release workflow (in `gear-cadre-releases`) and `build-download-site.mjs` run under plain `node` on a sparse checkout with **no `node_modules`**, which is why nothing there may import a package. The app bundles `CHANGELOG.md` via `?raw`, parses it with the same module, and renders entries with the existing `MarkdownContent`.

**Tech Stack:** Node ESM + `node:test` (scripts), React 19 + vitest + Testing Library (client), Playwright (e2e), zustand store (`store.ts`), GitHub Actions.

Spec: `docs/superpowers/specs/2026-10-23-changelog-design.md`.

## Conventions for every task

- Work in `D:\cadre\.claude\worktrees\feat-changelog` (branch `worktree-feat-changelog`). Working copies are CRLF (`autocrlf=true`); edit with the Edit/Write tools, never `sed -i`.
- Script tests: `node --test packages/client/scripts/changelog.test.mjs` (CI already runs `packages/client/scripts/*.test.mjs`).
- Client tests: `pnpm --filter @cadre/client exec vitest run <files>` (never `npx vitest`).
- Commits are Conventional Commits, scope `desktop` unless stated, signed (plain `git commit`), no AI co-author trailer. Verify `git branch --show-current` is `worktree-feat-changelog` before each commit.

## File map

| file | responsibility |
|---|---|
| `packages/client/scripts/changelog.mjs` (new) | pure: parse, lint, version compare, range select, Markdown-subset → HTML |
| `packages/client/scripts/changelog.d.mts` (new) | types for `src/` imports |
| `packages/client/scripts/changelog-cli.mjs` (new) | `notes <version>` / `check [version]` |
| `packages/client/scripts/changelog.test.mjs` (new) | node:test for both, plus the real `CHANGELOG.md` |
| `packages/client/scripts/build-download-site.mjs` | `--changelog <file>`: `downloads.json.notesHtml`, `changelog.html` |
| `packages/client/scripts/build-download-site.test.mjs` (new) | runs the builder against a temp artifact dir |
| `deploy/download-site/index.html` | "What's new" section + "Full changelog" link |
| `deploy/download-site/changelog.html` (new) | page template with a `<!-- CHANGELOG -->` slot |
| `CHANGELOG.md` | backfilled entries |
| `packages/client/src/changelog/changelog.ts` (new) | `loadChangelog()` (`?raw` chunk) |
| `packages/client/src/changelog/whatsNew.ts` (new) | `decideWhatsNew()` pure |
| `packages/client/src/changelog/WhatsNewDialog.tsx` (new) | dialog, since/full modes |
| `packages/client/src/changelog/WhatsNewOnLaunch.tsx` (new) | startup decision, desktop only |
| `packages/client/src/store/store.ts` | `lastSeenVersion` setting + setter |
| `packages/client/src/components/settings/AboutSettings.tsx` | "What's new" button |
| `packages/client/src/components/AppShell.tsx` | mount `WhatsNewOnLaunch` |
| `packages/client/src/i18n/catalogs/{en,zh-CN}/settings.ts` | `settings.whatsNew.*`, `settings.about.whatsNew` |
| `packages/client/src/scenarios/registry.tsx`, `packages/client/e2e/whats-new.spec.ts` | scenario + e2e |
| `.github/workflows/ci.yml`, root `package.json` | `check:changelog` |
| `docs/releasing.md`, `CONTRIBUTING.md`, `docs/user-guide.md` | process + user docs |
| `gear-cadre-releases/.github/workflows/release.yml` | separate repo PR (Task 14) |

---

### Task 1: Changelog parser, lint and version helpers

**Files:**
- Create: `packages/client/scripts/changelog.mjs`
- Create: `packages/client/scripts/changelog.d.mts`
- Test: `packages/client/scripts/changelog.test.mjs`

- [ ] **Step 1: Write the failing tests**

```js
// packages/client/scripts/changelog.test.mjs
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
```

- [ ] **Step 2: Run to verify it fails**

Run: `node --test packages/client/scripts/changelog.test.mjs`
Expected: FAIL — `Cannot find module '.../changelog.mjs'`.

- [ ] **Step 3: Implement**

```js
// packages/client/scripts/changelog.mjs
// `CHANGELOG.md`, read by machines.
//
// **Dependency-free on purpose.** The release workflow in gear-cadre-releases runs this under plain
// `node` on a sparse checkout that has no `node_modules`, and the app imports it into the page. So it
// imports nothing, not even `node:` modules — the CLI that reads files is `changelog-cli.mjs`.
//
// The format is a convention the file already followed: a version entry starts with exactly
// `## [MAJOR.MINOR.PATCH] — YYYY-MM-DD` (an em dash), newest first. Any other `##` heading -- the
// `[Unreleased]` section, prose sections -- ends the entry above it and is not one itself.

const ENTRY = /^## \[(\d+)\.(\d+)\.(\d+)\] — (\d{4}-\d{2}-\d{2})\s*$/;
const FENCE = /^\s*(```|~~~)/;

/** @returns {{ version: string, date: string, markdown: string }[]} newest first, as written */
export function parseChangelog(text) {
  const entries = [];
  let current = null;
  let fenced = false;
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (FENCE.test(line)) fenced = !fenced;
    if (!fenced && line.startsWith("## ")) {
      if (current) entries.push(finish(current));
      const m = ENTRY.exec(line);
      current = m ? { version: `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}`, date: m[4], lines: [] } : null;
      continue;
    }
    if (current) current.lines.push(line);
  }
  if (current) entries.push(finish(current));
  return entries;
}

function finish({ version, date, lines }) {
  return { version, date, markdown: lines.join("\n").trim() };
}

/** Numeric `MAJOR.MINOR.PATCH` order. Anything unparseable sorts as 0.0.0. */
export function compareVersions(a, b) {
  const pa = String(a).split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function isVersion(value) {
  return typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value);
}

export function entryFor(entries, version) {
  return entries.find((e) => compareVersions(e.version, version) === 0);
}

/** Entries newer than `after` (exclusive; `null` = from the beginning) up to `upTo` (inclusive). */
export function entriesBetween(entries, after, upTo) {
  return entries
    .filter((e) => (after === null || compareVersions(e.version, after) > 0) && compareVersions(e.version, upTo) <= 0)
    .sort((x, y) => compareVersions(y.version, x.version));
}

/** Every reason this file would mislead a reader or a tool, one line each; `[]` when clean. */
export function lintChangelog(text) {
  const problems = [];
  const seen = new Set();
  let previous = null;
  let fenced = false;
  text.replace(/\r\n?/g, "\n").split("\n").forEach((line, index) => {
    if (FENCE.test(line)) fenced = !fenced;
    if (fenced || !line.startsWith("## [") || line.startsWith("## [Unreleased]")) return;
    const m = ENTRY.exec(line);
    if (!m) {
      problems.push(`line ${index + 1}: "${line}" is not "## [MAJOR.MINOR.PATCH] — YYYY-MM-DD"`);
      return;
    }
    const version = `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}`;
    const date = m[4];
    const parsed = new Date(`${date}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      problems.push(`line ${index + 1}: ${date} is not a date`);
    }
    if (seen.has(version)) problems.push(`line ${index + 1}: ${version} appears twice`);
    else if (previous !== null && compareVersions(version, previous) >= 0) {
      problems.push(`line ${index + 1}: ${version} is listed below ${previous} but is not older than ${previous}`);
    }
    seen.add(version);
    previous = version;
  });
  return problems;
}
```

The duplicate `0.2.4` reports "appears twice" and **not** also an ordering problem (the `else`), so `bad` yields exactly 4 problems: the hyphen heading, the duplicate, 0.2.5's ordering, and 0.2.1's date.

```ts
// packages/client/scripts/changelog.d.mts
export interface ChangelogEntry {
  version: string;
  /** `YYYY-MM-DD`, the publish date. */
  date: string;
  /** The entry's body below its heading, trimmed. */
  markdown: string;
}
export function parseChangelog(text: string): ChangelogEntry[];
export function compareVersions(a: string, b: string): number;
export function isVersion(value: unknown): value is string;
export function entryFor(entries: ChangelogEntry[], version: string): ChangelogEntry | undefined;
export function entriesBetween(entries: ChangelogEntry[], after: string | null, upTo: string): ChangelogEntry[];
export function lintChangelog(text: string): string[];
export function renderMarkdownSubset(markdown: string): string;
```

(`renderMarkdownSubset` is implemented in Task 2; declaring it now keeps the file in one place.)

- [ ] **Step 4: Run to verify it passes**

Run: `node --test packages/client/scripts/changelog.test.mjs`
Expected: 4 passing.

- [ ] **Step 5: Falsify** — change `ENTRY`'s ` — ` to ` - `, rerun, watch the first test fail; restore with the Edit tool (not `git checkout`), rerun green.

- [ ] **Step 6: Commit**

```bash
git add packages/client/scripts/changelog.mjs packages/client/scripts/changelog.d.mts packages/client/scripts/changelog.test.mjs
git commit -m "feat(desktop): parse CHANGELOG.md without dependencies"
```

---

### Task 2: Markdown subset → escaped HTML (for the download site)

**Files:**
- Modify: `packages/client/scripts/changelog.mjs`
- Test: `packages/client/scripts/changelog.test.mjs`

- [ ] **Step 1: Write failing tests** (append)

```js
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
```

- [ ] **Step 2: Run** `node --test packages/client/scripts/changelog.test.mjs` — Expected: FAIL, `renderMarkdownSubset` is not exported.

- [ ] **Step 3: Implement** (append to `changelog.mjs`)

```js
// ---------------------------------------------------------------------------------------------
// The download site's renderer.
//
// A subset, because the file is ours and the alternative is a dependency the release workflow
// cannot install: headings, paragraphs, nested `-`/`*` lists with continuation lines, fenced code,
// and inline `code`, **bold**, _em_/*em*, [links](https://...). Everything is HTML-escaped first,
// so markup in an entry is shown, never run. A link that is not http(s) keeps its text and loses
// its target: repo-relative links point into a private repository, and `javascript:` is not a link.
// ---------------------------------------------------------------------------------------------

const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function inline(text) {
  return text
    .split(/(`[^`]*`)/)
    .map((part, i) => {
      if (i % 2 === 1) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      return escapeHtml(part)
        .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) =>
          /^https?:\/\//i.test(url) ? `<a href="${url}" rel="noopener">${label}</a>` : label)
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|[^\w*])[*_]([^*_\s][^*_]*?)[*_](?=[^\w*]|$)/g, "$1<em>$2</em>");
    })
    .join("");
}

const ITEM = /^(\s*)[-*] (.*)$/;

export function renderMarkdownSubset(markdown) {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") { i++; continue; }
    if (FENCE.test(line)) {
      const body = [];
      i++;
      while (i < lines.length && !FENCE.test(lines[i])) body.push(lines[i++]);
      i++;
      out.push(`<pre><code>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = /^(#{1,6}) (.*)$/.exec(line);
    if (heading) {
      out.push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`);
      i++;
      continue;
    }
    if (ITEM.test(line)) {
      const items = [];
      while (i < lines.length && lines[i].trim() !== "" && !FENCE.test(lines[i])) {
        const m = ITEM.exec(lines[i]);
        if (m) items.push({ indent: m[1].length, text: m[2] });
        else items[items.length - 1].text += ` ${lines[i].trim()}`;
        i++;
      }
      out.push(renderList(items, 0, items.length));
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() !== "" && !FENCE.test(lines[i]) && !ITEM.test(lines[i]) && !/^#{1,6} /.test(lines[i])) {
      para.push(lines[i++].trim());
    }
    out.push(`<p>${inline(para.join(" "))}</p>`);
  }
  return out.join("\n");
}

/** `items[from, to)` as one `<ul>`, nesting every deeper-indented run under the item above it. */
function renderList(items, from, to) {
  const indent = items[from].indent;
  let html = "<ul>";
  let i = from;
  while (i < to) {
    let j = i + 1;
    while (j < to && items[j].indent > indent) j++;
    html += `<li>${inline(items[i].text)}${j > i + 1 ? renderList(items, i + 1, j) : ""}</li>`;
    i = j;
  }
  return `${html}</ul>`;
}
```

- [ ] **Step 4: Run** — Expected: all tests pass. If the `_em_` regex mis-fires on `snake_case` words in the real changelog, Task 4's real-file test will show it; the `[^\w*]` boundary guards it.

- [ ] **Step 5: Falsify** — remove `escapeHtml(` from the non-code branch (use `part`), watch the escape test fail; restore.

- [ ] **Step 6: Commit**

```bash
git add packages/client/scripts/changelog.mjs packages/client/scripts/changelog.test.mjs
git commit -m "feat(desktop): render changelog entries to escaped HTML"
```

---

### Task 3: The CLI and the CI check

**Files:**
- Create: `packages/client/scripts/changelog-cli.mjs`
- Modify: `packages/client/scripts/changelog.test.mjs`, root `package.json` (scripts), `.github/workflows/ci.yml` (after the `Plugin package build (node --test)` step)

- [ ] **Step 1: Failing tests** (append)

```js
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
```

- [ ] **Step 2: Run** — FAIL (no CLI).

- [ ] **Step 3: Implement**

```js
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
```

- [ ] **Step 4: Run** — all pass.

- [ ] **Step 5: Wire it up.** Root `package.json` `scripts`, beside `check:doc-links`:

```json
"check:changelog": "node packages/client/scripts/changelog-cli.mjs check",
```

`.github/workflows/ci.yml`, a step directly after `Plugin package build (node --test)` in the same job:

```yaml
      # The release workflow refuses to publish a version with no entry; this is the same check on
      # every commit, against the version the tree carries (the last released one between releases).
      - name: Changelog parses and covers the current version
        run: pnpm check:changelog
```

- [ ] **Step 6: Run** `pnpm check:changelog` — at this point the real file has an entry for 0.2.22 but lint may fail on the existing file's 0.2.19 ordering/date; whatever it reports is Task 4's input. Do not fix the file here.

- [ ] **Step 7: Commit**

```bash
git add packages/client/scripts/changelog-cli.mjs packages/client/scripts/changelog.test.mjs package.json .github/workflows/ci.yml
git commit -m "ci(desktop): check CHANGELOG.md covers the current version"
```

---

### Task 4: Backfill `CHANGELOG.md` for 0.1.14 – 0.2.22

Research and writing, not code. Output: every published version has a full entry, each derived from its exact commit range.

**Files:**
- Modify: `CHANGELOG.md` (each entry records its source commit in its last line, so no separate table is kept)
- Test: `packages/client/scripts/changelog.test.mjs`

- [ ] **Step 1: Build the version → source-commit table.**

0.2.x (releases repo; the run log carries the checkout):

```bash
gh run list --repo AlayaCapybara/gear-cadre-releases --workflow release.yml --limit 40 \
  --json databaseId,number,conclusion,createdAt -q '.[] | select(.conclusion=="success") | "\(.databaseId) \(.number) \(.createdAt)"' > /tmp/runs.txt
while read id num at; do
  sha=$(gh run view "$id" --repo AlayaCapybara/gear-cadre-releases --log 2>/dev/null | grep -m1 -oE 'HEAD is now at [0-9a-f]+' | awk '{print $4}')
  ver=$(gh run view "$id" --repo AlayaCapybara/gear-cadre-releases --log 2>/dev/null | grep -m1 -oE 'version=[0-9]+\.[0-9]+\.[0-9]+' | cut -d= -f2)
  echo "$num $at $ver $sha"
done < /tmp/runs.txt
```

If `version=` is not in the log, map by publish time against `gh release list` (each release is created ~25 min after its run starts). 0.1.x: in-repo runs 14 – 20 → 0.1.14 – 0.1.20, `headSha` from `gh run list --workflow release.yml --json number,headSha`. Cross-check against existing tags (`git tag -l 'v0.*' --format='%(refname:short) %(objectname:short) %(*objectname:short)'`). Record the table in the task notes; every row must have a full SHA reachable from `origin/main` (`git merge-base --is-ancestor <sha> origin/main`).

- [ ] **Step 2: For each version, list what changed.** For consecutive published versions `P` → `V`:

```bash
git log --first-parent --format='%h %s' P_SHA..V_SHA -- . ':!plugins'
git log --format='%s' P_SHA..V_SHA | grep -E '^(feat|fix|perf|security)' | sort
git diff --submodule=log P_SHA V_SHA -- plugins | head -40   # plugin pin bumps
```

For 0.1.14, the range starts at the first commit of the 0.1 line's first published build; describe it as "the first public build" with its notable features (read `git log --first-parent` up to it, summarise, don't enumerate hundreds of commits).

- [ ] **Step 3: Write each entry** in the existing house style (see the current 0.2.22 entry): heading `## [V] — <GitHub release publish date, UTC>`, a one-line summary paragraph, then `### Added` / `### Changed` / `### Fixed` / `### Security` as applicable, bullets written for a user ("what you see now"), PR numbers in parentheses, no repo-relative links (they do not render on the site or in the app), no exploit detail in security notes. Keep existing 0.2.16 – 0.2.19 and 0.2.22 prose; convert their `Fixed:` / `Changed:` prose labels to `### Fixed` / `### Changed`; correct 0.2.19's date to 2026-10-12; write 0.2.20 and 0.2.21. Replace the "0.2.x internal preview" table with entries: 0.2.2 – 0.2.5 each one line ("Rebuilt from 0.2.1's source while the release pipeline moved; nothing changed."), 0.2.7's entry notes 0.2.6 was never published, 0.2.15's notes 0.2.14 was never published. End each entry with a line `Source: \`<short sha>\`.`.

Update the preamble: say the file is the source of the release notes, the download site's changelog and the app's "What's new", and that a version cannot be published without an entry (link `docs/releasing.md`).

- [ ] **Step 4: Real-file test** (append to `changelog.test.mjs`)

```js
import { readFileSync } from "node:fs";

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
```

- [ ] **Step 5: Run** `node --test packages/client/scripts/changelog.test.mjs` and `pnpm check:changelog` — both green. Falsify: delete the 0.2.20 heading, watch the first test fail naming 0.2.20; restore.

- [ ] **Step 6: Commit**

```bash
git add CHANGELOG.md packages/client/scripts/changelog.test.mjs
git commit -m "docs(desktop): rebuild the changelog for every published version"
```

---

### Task 5: Download site — notes on the front page, a changelog page

**Files:**
- Modify: `packages/client/scripts/build-download-site.mjs`
- Modify: `deploy/download-site/index.html`
- Create: `deploy/download-site/changelog.html`
- Test: `packages/client/scripts/build-download-site.test.mjs`

- [ ] **Step 1: Failing test**

```js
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
});

test("without --changelog the site is what it always was", () => {
  const f = fixture();
  assert.equal(build(f).status, 0);
  const downloads = JSON.parse(readFileSync(join(f.root, "site", "downloads.json"), "utf8"));
  assert.equal("notesHtml" in downloads, false);
  assert.equal(existsSync(join(f.root, "site", "changelog.html")), false);
});
```

- [ ] **Step 2: Run** `node --test packages/client/scripts/build-download-site.test.mjs` — FAIL (no `notesHtml`, no `changelog.html` template).

- [ ] **Step 3: Implement in `build-download-site.mjs`.**

Add the import and argument near the top (after `const noMirror = …`):

```js
import { entryFor, parseChangelog, renderMarkdownSubset } from "./changelog.mjs";

/**
 * `CHANGELOG.md`, when the caller has it. Optional so an older `release.yml` that never passes it
 * keeps building the page it always built; when given, the version being published **must** have an
 * entry, because a page announcing a release under the previous one's notes is worse than none.
 */
const changelogPath = arg("changelog", false);
```

(`import` statements must sit with the existing imports at the top of the module.)

Replace the template copy loop with one that leaves `changelog.html` out unless it is filled:

```js
for (const file of readdirSync(template)) {
  if (file === "changelog.html") continue;
  copyFileSync(join(template, file), join(out, file));
}

let notesHtml;
if (changelogPath !== undefined) {
  const entries = parseChangelog(readFileSync(changelogPath, "utf8"));
  const current = entryFor(entries, version);
  if (!current) throw new Error(`${changelogPath} has no entry for ${version}`);
  notesHtml = renderMarkdownSubset(current.markdown);
  const body = entries
    .map((e) => `<article class="entry" id="v${e.version}">\n<h2><a href="#v${e.version}">${e.version}</a> <time datetime="${e.date}">${e.date}</time></h2>\n${renderMarkdownSubset(e.markdown)}\n</article>`)
    .join("\n");
  const page = readFileSync(join(template, "changelog.html"), "utf8");
  if (!page.includes("<!-- CHANGELOG -->")) throw new Error("changelog.html template has no <!-- CHANGELOG --> slot");
  writeFileSync(join(out, "changelog.html"), page.replace("<!-- CHANGELOG -->", body));
}
```

Change the `downloads.json` write to include it when present:

```js
writeFileSync(
  join(out, "downloads.json"),
  `${JSON.stringify({ version, published: new Date().toISOString(), platforms, ...(notesHtml === undefined ? {} : { notesHtml }) }, null, 2)}\n`,
);
```

And a log line beside the others: `if (notesHtml !== undefined) console.log("  changelog: front-page notes and changelog.html written");`. Also add `--changelog CHANGELOG.md` to the usage comment at the top.

Uncaught `throw` exits the process with status 1 and the message on stderr, which is what the test expects.

- [ ] **Step 4: `deploy/download-site/changelog.html`.** Copy `index.html`'s `<head>` (charset, viewport, icon, the whole `<style>` block) verbatim, title `Gear Cadre — changelog`, plus these rules appended inside `<style>`:

```css
  .entry { border-top: 1px solid var(--rule); padding: 1.5rem 0; }
  .entry h2 { font-family: var(--serif); font-weight: 500; margin: 0 0 .75rem; }
  .entry h2 a { color: var(--ink); text-decoration: none; }
  .entry h2 time { color: var(--muted); font-family: var(--mono); font-size: .8em; margin-left: .75rem; }
  .entry h3 { color: var(--signal); font-size: .85rem; letter-spacing: .08em; text-transform: uppercase; margin: 1.25rem 0 .5rem; }
  .entry li { margin: .35rem 0; }
  .entry code { background: var(--signal-dim); padding: 0 .25em; }
  .entry a { color: var(--signal); }
```

Body:

```html
<body>
  <main>
    <p><a href="./" style="color:var(--signal)">← Downloads</a></p>
    <h1 style="font-family:var(--serif);font-weight:500">Changelog</h1>
    <!-- Filled by build-download-site.mjs from CHANGELOG.md; the slot below is replaced whole. -->
    <!-- CHANGELOG -->
  </main>
</body>
</html>
```

(Read `index.html` first and reuse its actual `<main>` wrapper class names so the page inherits the gutter and width.)

- [ ] **Step 5: `deploy/download-site/index.html`.** After the `#rows` section add:

```html
    <section class="notes rise" id="notes" style="animation-delay: 0.36s" aria-label="What's new" hidden>
      <h2>What's new</h2>
      <div id="notes-body"></div>
      <p><a href="./changelog.html">Full changelog →</a></p>
    </section>
```

Styles in the existing `<style>` (same palette as above, `.notes h2` serif, `.notes h3` signal uppercase, `.notes a` signal). In `render(data)`, at the end:

```js
    // Pre-rendered and escaped by build-download-site.mjs (changelog.mjs); a site built without
    // --changelog has no field and the section stays hidden.
    if (typeof data.notesHtml === "string") {
      document.getElementById("notes-body").innerHTML = data.notesHtml;
      document.getElementById("notes").hidden = false;
    }
```

- [ ] **Step 6: Run** `node --test packages/client/scripts/build-download-site.test.mjs packages/client/scripts/changelog.test.mjs` — green.

- [ ] **Step 7: Look at it.** Build a site from a fake artifact tree (as the test's `fixture()` does) but with `--changelog CHANGELOG.md` (the real file) and `--version 0.2.22`, into `$TEMP/cadre-site`. Serve it — `fetch("./downloads.json")` fails under `file://` — with `npx --yes serve -l 4599 "$TEMP/cadre-site"`. Open `http://localhost:4599/` and `/changelog.html` in the Playwright browser, take full-page screenshots, and Read them. Fix anything that renders badly; stop the server.

- [ ] **Step 8: Commit**

```bash
git add packages/client/scripts/build-download-site.mjs packages/client/scripts/build-download-site.test.mjs deploy/download-site/index.html deploy/download-site/changelog.html
git commit -m "feat(desktop): show release notes and a changelog on the download site"
```

---

### Task 6: `lastSeenVersion` setting

**Files:**
- Modify: `packages/client/src/store/store.ts` (SessionState ~L812, actions ~L1276, PersistedSettings ~L1530, `parseSettings` existing-doc return ~L2182 and empty-doc branch ~L1935, `currentSettings` ~L2713, `createSessionStore` initial ~L3190, setter ~L4319)
- Test: `packages/client/src/store/lastSeenVersion.test.ts` (new)

Semantics: `undefined` = this launch found no settings document (fresh install; record silently); `null` = a document exists that predates the field (an existing user; show the current entry); a string = the version whose notes were last shown.

- [ ] **Step 1: Failing test**

```ts
// packages/client/src/store/lastSeenVersion.test.ts
import { describe, expect, it } from "vitest";
import { createSessionStore, settingsFromDocument } from "./store.js";

describe("lastSeenVersion", () => {
  it("is undefined for a fresh install, null for a document from before the field, and kept when set", () => {
    expect(settingsFromDocument(undefined).lastSeenVersion).toBeUndefined();
    expect(settingsFromDocument(JSON.stringify({ themeId: "x" })).lastSeenVersion).toBeNull();
    expect(settingsFromDocument(JSON.stringify({ lastSeenVersion: "0.2.22" })).lastSeenVersion).toBe("0.2.22");
    expect(settingsFromDocument(JSON.stringify({ lastSeenVersion: 7 })).lastSeenVersion).toBeNull();
  });

  it("round-trips through the setter into the persisted document", () => {
    const store = createSessionStore({ settings: settingsFromDocument(JSON.stringify({})) });
    expect(store.getState().lastSeenVersion).toBeNull();
    store.getState().setLastSeenVersion("0.2.23");
    expect(store.getState().lastSeenVersion).toBe("0.2.23");
    const written = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}");
    expect(written.lastSeenVersion).toBe("0.2.23");
  });
});
```

(Check `STORAGE_KEY` in `store.ts`; if it is not `"cadre.settings"`, use its value. If `createSessionStore`'s option is not named `settings`, read its signature at ~L3019 and adapt.)

- [ ] **Step 2: Run** `pnpm --filter @cadre/client exec vitest run src/store/lastSeenVersion.test.ts` — FAIL (property missing / not a function).

- [ ] **Step 3: Implement**, following `autoInstallUpdates` at each site:

SessionState (after `autoInstallUpdates: boolean;`):
```ts
  /**
   * The version whose "What's new" was last shown, so the next launch on a newer build shows what
   * changed since (`WhatsNewOnLaunch`). `undefined` when this launch found no settings document -
   * a fresh install, which is recorded without showing anything; `null` when a document exists that
   * predates the field - an existing user upgrading, who is shown the current version's notes.
   */
  lastSeenVersion: string | null | undefined;
```
Actions (after `setAutoInstallUpdates`):
```ts
  /** See {@link SessionState.lastSeenVersion}. Set when "What's new" closes, or silently on a fresh install. */
  setLastSeenVersion(version: string): void;
```
PersistedSettings (after `autoInstallUpdates: boolean;`):
```ts
  /** See {@link SessionState.lastSeenVersion}. Absent in a fresh install's defaults. */
  lastSeenVersion?: string | null;
```
`defaultSettings()`: add nothing (absent = `undefined`).
`parseSettings` empty-document branch (L1935): add `lastSeenVersion: null` to the spread object (a truncated file is not a fresh install, per the comment above it).
`parseSettings` existing-document return (after `autoInstallUpdates: persistedFields.autoInstallUpdates === true,`):
```ts
      // An existing document without the field is a user upgrading to the first build that has it:
      // `null`, which shows the current notes once. Never `undefined` here - that means fresh install.
      lastSeenVersion: typeof persistedFields.lastSeenVersion === "string" ? persistedFields.lastSeenVersion : null,
```
`currentSettings` (after `autoInstallUpdates: s.autoInstallUpdates,`): `lastSeenVersion: s.lastSeenVersion,`
`createSessionStore` initial (after `autoInstallUpdates: initial.autoInstallUpdates,`): `lastSeenVersion: initial.lastSeenVersion,`
Setter (after `setAutoInstallUpdates`):
```ts
    setLastSeenVersion: (version) => { set({ lastSeenVersion: version }); saveSettings(currentSettings(get)); },
```

- [ ] **Step 4: Run** the test — PASS. Then `pnpm --filter @cadre/client exec tsc -b --force` — clean (other tests constructing `PersistedSettings` literals compile because the field is optional).

- [ ] **Step 5: Falsify** — change the existing-doc line to `: undefined`, watch the first test fail; restore.

- [ ] **Step 6: Commit**

```bash
git add packages/client/src/store/store.ts packages/client/src/store/lastSeenVersion.test.ts
git commit -m "feat(desktop): remember the last version whose notes were shown"
```

---

### Task 7: Load the bundled changelog; decide what to show

**Files:**
- Create: `packages/client/src/changelog/changelog.ts`
- Create: `packages/client/src/changelog/whatsNew.ts`
- Test: `packages/client/src/changelog/whatsNew.test.ts`

- [ ] **Step 1: Failing tests**

```ts
// packages/client/src/changelog/whatsNew.test.ts
import { describe, expect, it } from "vitest";
import { decideWhatsNew } from "./whatsNew.js";
import { loadChangelog } from "./changelog.js";
import type { ChangelogEntry } from "../../scripts/changelog.mjs";

const e = (version: string): ChangelogEntry => ({ version, date: "2026-10-01", markdown: `notes ${version}` });
const ENTRIES = [e("0.2.23"), e("0.2.22"), e("0.2.21"), e("0.2.20")];

describe("decideWhatsNew", () => {
  it("records silently on a fresh install", () => {
    expect(decideWhatsNew(undefined, "0.2.23", ENTRIES)).toEqual({ kind: "record" });
  });
  it("shows only the current notes to an existing user upgrading to the first build with this", () => {
    expect(decideWhatsNew(null, "0.2.23", ENTRIES)).toEqual({ kind: "show", entries: [ENTRIES[0]] });
  });
  it("shows every version since the last one seen, newest first, across skipped updates", () => {
    expect(decideWhatsNew("0.2.20", "0.2.23", ENTRIES)).toEqual({ kind: "show", entries: ENTRIES.slice(0, 3) });
  });
  it("does nothing on the same version or a downgrade", () => {
    expect(decideWhatsNew("0.2.23", "0.2.23", ENTRIES)).toEqual({ kind: "none" });
    expect(decideWhatsNew("0.2.23", "0.2.22", ENTRIES)).toEqual({ kind: "none" });
  });
  it("records rather than shows an empty dialog when the running version has no notes", () => {
    expect(decideWhatsNew("0.2.22", "0.2.24", [e("0.2.22")])).toEqual({ kind: "record" });
    expect(decideWhatsNew(null, "0.2.24", ENTRIES)).toEqual({ kind: "record" });
  });
  it("does nothing for a build that is not a release version", () => {
    expect(decideWhatsNew("0.2.22", "dev", ENTRIES)).toEqual({ kind: "none" });
  });
});

describe("loadChangelog", () => {
  it("bundles the repository's CHANGELOG.md with the current version in it", async () => {
    const entries = await loadChangelog();
    expect(entries.length).toBeGreaterThan(20);
    expect(entries.some((x) => x.version === "0.2.22")).toBe(true);
  });
});
```

- [ ] **Step 2: Run** `pnpm --filter @cadre/client exec vitest run src/changelog/whatsNew.test.ts` — FAIL (modules missing).

- [ ] **Step 3: Implement**

```ts
// packages/client/src/changelog/changelog.ts
import { parseChangelog, type ChangelogEntry } from "../../scripts/changelog.mjs";

/**
 * The repository's `CHANGELOG.md`, parsed: what "What's new" and Settings › About show.
 *
 * Bundled rather than fetched, as `THIRD_PARTY_NOTICES` is (`thirdPartyNotices.ts`): it works
 * offline and in the browser build, and it always describes the build that carries it - the release
 * workflow refuses to publish a version whose entry is missing. A dynamic import, so the text is its
 * own chunk, fetched when something asks for it.
 */
export async function loadChangelog(): Promise<ChangelogEntry[]> {
  return parseChangelog((await import("../../../../CHANGELOG.md?raw")).default);
}
```

```ts
// packages/client/src/changelog/whatsNew.ts
import { compareVersions, entriesBetween, entryFor, isVersion, type ChangelogEntry } from "../../scripts/changelog.mjs";

export type WhatsNewDecision =
  | { kind: "none" }
  /** Remember `current` without showing anything. */
  | { kind: "record" }
  | { kind: "show"; entries: ChangelogEntry[] };

/**
 * What the first launch of `current` should do, given the version whose notes were last shown
 * (`SessionState.lastSeenVersion`: `undefined` fresh install, `null` existing user from before it).
 */
export function decideWhatsNew(lastSeen: string | null | undefined, current: string, entries: ChangelogEntry[]): WhatsNewDecision {
  if (!isVersion(current)) return { kind: "none" };
  if (lastSeen === undefined) return { kind: "record" };
  if (lastSeen !== null && compareVersions(current, lastSeen) <= 0) return { kind: "none" };
  const shown = lastSeen === null
    ? [entryFor(entries, current)].filter((x): x is ChangelogEntry => x !== undefined)
    : entriesBetween(entries, lastSeen, current);
  // A build with no entry of its own (a source build between releases) would open on older notes
  // under a title naming this version; record it instead and say nothing.
  if (!entryFor(shown, current)) return { kind: "record" };
  return { kind: "show", entries: shown };
}
```

- [ ] **Step 4: Run** — PASS. If TypeScript cannot resolve `../../scripts/changelog.mjs` types, confirm `changelog.d.mts` sits beside it (Bundler resolution maps `.mjs` → `.d.mts`).

- [ ] **Step 5: Falsify** — drop the `if (!entryFor(shown, current))` guard, watch "records rather than shows" fail; restore.

- [ ] **Step 6: Commit**

```bash
git add packages/client/src/changelog
git commit -m "feat(desktop): decide which release notes a launch should show"
```

---

### Task 8: `WhatsNewDialog` and its strings

**Files:**
- Create: `packages/client/src/changelog/WhatsNewDialog.tsx`
- Modify: `packages/client/src/i18n/catalogs/en/settings.ts`, `packages/client/src/i18n/catalogs/zh-CN/settings.ts`
- Test: `packages/client/src/changelog/WhatsNewDialog.test.tsx`

- [ ] **Step 1: Strings.** In `en/settings.ts`, inside `about`, add `whatsNew: "What's new",`; and a new top-level group next to `about`:

```ts
  whatsNew: {
    titleSince: "What's new in {{version}}",
    titleFull: "Changelog",
    viewFull: "View full changelog",
    close: "Close",
    loading: "Loading…",
    failed: "The changelog could not be loaded.",
  },
```

`zh-CN/settings.ts`: `about.whatsNew: "更新内容",` and

```ts
  whatsNew: {
    titleSince: "{{version}} 的更新内容",
    titleFull: "更新日志",
    viewFull: "查看完整更新日志",
    close: "关闭",
    loading: "正在加载…",
    failed: "无法加载更新日志。",
  },
```

(If the catalogs have a key-parity test, it will enforce both; run it in Step 4.)

- [ ] **Step 2: Failing test**

```tsx
// packages/client/src/changelog/WhatsNewDialog.test.tsx
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { WhatsNewDialog } from "./WhatsNewDialog.js";
import type { ChangelogEntry } from "../../scripts/changelog.mjs";

const e = (version: string, markdown: string): ChangelogEntry => ({ version, date: "2026-10-15", markdown });
const ALL = [e("0.2.23", "### Fixed\n\n- **Newest** fix"), e("0.2.22", "Older notes"), e("0.2.21", "Oldest notes")];

describe("WhatsNewDialog", () => {
  it("since mode shows the given entries and switches to the full history on request", async () => {
    render(<WhatsNewDialog open onClose={() => {}} version="0.2.23" entries={ALL.slice(0, 1)} load={async () => ALL} />);
    expect(screen.getByRole("heading", { name: "What's new in 0.2.23" })).toBeDefined();
    expect(screen.getByText("Newest")).toBeDefined();
    expect(screen.queryByText("Older notes")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "View full changelog" }));
    expect(await screen.findByText("Oldest notes")).toBeDefined();
    expect(screen.getByRole("heading", { name: "Changelog" })).toBeDefined();
  });

  it("full mode loads everything, and says so when loading fails", async () => {
    const { unmount } = render(<WhatsNewDialog open onClose={() => {}} load={async () => ALL} />);
    expect(await screen.findByText("Older notes")).toBeDefined();
    unmount();
    render(<WhatsNewDialog open onClose={() => {}} load={async () => { throw new Error("x"); }} />);
    expect(await screen.findByRole("alert")).toBeDefined();
  });

  it("closes from its button", () => {
    let closed = 0;
    render(<WhatsNewDialog open onClose={() => { closed++; }} version="0.2.23" entries={ALL.slice(0, 1)} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);
    expect(closed).toBe(1);
  });
});
```

- [ ] **Step 3: Run** `pnpm --filter @cadre/client exec vitest run src/changelog/WhatsNewDialog.test.tsx` — FAIL (module missing).

- [ ] **Step 4: Implement**

```tsx
// packages/client/src/changelog/WhatsNewDialog.tsx
import { useEffect, useState } from "react";
import type { ChangelogEntry } from "../../scripts/changelog.mjs";
import { useT } from "../i18n/index.js";
import { MarkdownContent } from "../components/markdown/Markdown.js";
import { Button } from "../components/ui/button.js";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog.js";
import { loadChangelog } from "./changelog.js";

type Full = { status: "loading" } | { status: "shown"; entries: ChangelogEntry[] } | { status: "failed" };

/**
 * Release notes. With `version` + `entries` it opens on what changed since the last version seen
 * (the first launch after an update); without them, on the whole history (Settings › About).
 */
export function WhatsNewDialog({
  open,
  onClose,
  version,
  entries,
  load = loadChangelog,
}: {
  open: boolean;
  onClose: () => void;
  version?: string;
  entries?: ChangelogEntry[];
  load?: () => Promise<ChangelogEntry[]>;
}) {
  const t = useT();
  const [full, setFull] = useState<Full | null>(entries === undefined ? { status: "loading" } : null);

  useEffect(() => {
    if (!open || full?.status !== "loading") return;
    let cancelled = false;
    load().then(
      (all) => { if (!cancelled) setFull({ status: "shown", entries: all }); },
      () => { if (!cancelled) setFull({ status: "failed" }); },
    );
    return () => { cancelled = true; };
  }, [open, full, load]);

  const shown = full === null ? entries ?? [] : full.status === "shown" ? full.entries : [];
  const title = full === null && version ? t("settings.whatsNew.titleSince", { version }) : t("settings.whatsNew.titleFull");

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="flex max-h-[60vh] flex-col gap-6 overflow-y-auto pr-1" data-testid="whats-new-entries">
          {full?.status === "loading" ? <p className="text-sm text-muted-foreground">{t("settings.whatsNew.loading")}</p> : null}
          {full?.status === "failed" ? <p className="text-sm text-destructive" role="alert">{t("settings.whatsNew.failed")}</p> : null}
          {shown.map((entry) => (
            <section key={entry.version} aria-label={entry.version}>
              <h3 className="mb-2 font-mono text-sm text-muted-foreground">
                <span className="text-foreground">{entry.version}</span> · {entry.date}
              </h3>
              <MarkdownContent text={entry.markdown} variant="document" />
            </section>
          ))}
        </div>
        <DialogFooter>
          {full === null ? (
            <Button type="button" variant="outline" size="sm" onClick={() => setFull({ status: "loading" })}>
              {t("settings.whatsNew.viewFull")}
            </Button>
          ) : null}
          <Button type="button" size="sm" onClick={onClose}>{t("settings.whatsNew.close")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
```

- [ ] **Step 5: Run** the dialog test and the i18n catalog tests (`pnpm --filter @cadre/client exec vitest run src/changelog src/i18n`) — PASS. Note `DialogContent` renders its own sr-only "Close" (`misc.dialog.close`); the test clicks the last "Close" button, the footer's. If the dialog's own close label is also "Close", that is why `getAllByRole(...).at(-1)`.

- [ ] **Step 6: Commit**

```bash
git add packages/client/src/changelog/WhatsNewDialog.tsx packages/client/src/changelog/WhatsNewDialog.test.tsx packages/client/src/i18n/catalogs/en/settings.ts packages/client/src/i18n/catalogs/zh-CN/settings.ts
git commit -m "feat(desktop): a What's new dialog for release notes"
```

---

### Task 9: Show it on the first launch after an update

**Files:**
- Create: `packages/client/src/changelog/WhatsNewOnLaunch.tsx`
- Modify: `packages/client/src/components/AppShell.tsx:883` (beside `<AppUpdateNotice />`)
- Test: `packages/client/src/changelog/WhatsNewOnLaunch.test.tsx`

- [ ] **Step 1: Failing test**

```tsx
// packages/client/src/changelog/WhatsNewOnLaunch.test.tsx
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AppProvider } from "../react/context.js";
import { PlatformProvider } from "../platform/context.js";
import { platform as webPlatform } from "../platform/index.js";
import type { Platform } from "../platform/types.js";
import { createSessionStore, settingsFromDocument } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import type { ChangelogEntry } from "../../scripts/changelog.mjs";
import { WhatsNewOnLaunch } from "./WhatsNewOnLaunch.js";

const e = (version: string): ChangelogEntry => ({ version, date: "2026-10-15", markdown: `notes for ${version}` });
const ENTRIES = [e("0.2.23"), e("0.2.22")];

function mount(doc: string | undefined, kind: Platform["kind"] = "tauri") {
  const store = createSessionStore({ settings: settingsFromDocument(doc) });
  const platform: Platform = { ...webPlatform, kind, getAppVersion: async () => "0.2.23" };
  render(
    <PlatformProvider value={platform}>
      <AppProvider value={{ store, controller: {} as Controller }}>
        <WhatsNewOnLaunch load={async () => ENTRIES} />
      </AppProvider>
    </PlatformProvider>,
  );
  return store;
}

describe("WhatsNewOnLaunch", () => {
  it("opens on an update and records the version when closed", async () => {
    const store = mount(JSON.stringify({ lastSeenVersion: "0.2.22" }));
    expect(await screen.findByRole("heading", { name: "What's new in 0.2.23" })).toBeDefined();
    expect(store.getState().lastSeenVersion).toBe("0.2.22");
    fireEvent.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);
    expect(store.getState().lastSeenVersion).toBe("0.2.23");
  });

  it("records a fresh install without opening", async () => {
    const store = mount(undefined);
    await waitFor(() => expect(store.getState().lastSeenVersion).toBe("0.2.23"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("never opens in the browser build", async () => {
    const store = mount(JSON.stringify({ lastSeenVersion: "0.2.22" }), "web");
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(store.getState().lastSeenVersion).toBe("0.2.22");
  });
});
```

(Read `src/platform/context.tsx` for `PlatformProvider`'s prop name and `src/platform/index.ts` for the exported default platform; adapt the two lines if they differ.)

- [ ] **Step 2: Run** — FAIL (module missing).

- [ ] **Step 3: Implement**

```tsx
// packages/client/src/changelog/WhatsNewOnLaunch.tsx
import { useEffect, useRef, useState } from "react";
import type { ChangelogEntry } from "../../scripts/changelog.mjs";
import { usePlatform } from "../platform/context.js";
import { useSessionState } from "../react/context.js";
import { loadChangelog } from "./changelog.js";
import { decideWhatsNew } from "./whatsNew.js";
import { WhatsNewDialog } from "./WhatsNewDialog.js";

/**
 * The first launch of a newer build opens its release notes - every version since the one last
 * seen - and closing them records this one. Desktop only: a browser tab is not "updated", it is
 * whatever the relay serves today. See `decideWhatsNew` for every case.
 */
export function WhatsNewOnLaunch({ load = loadChangelog }: { load?: () => Promise<ChangelogEntry[]> } = {}) {
  const platform = usePlatform();
  const lastSeen = useSessionState((s) => s.lastSeenVersion);
  const setLastSeen = useSessionState((s) => s.setLastSeenVersion);
  // The value this launch started with. Read once, so recording the version cannot re-run the
  // decision; and not guarded by a "decided" ref, which StrictMode's rehearsal would trip and leave
  // the real mount deciding nothing.
  const atLaunch = useRef(lastSeen);
  const [shown, setShown] = useState<{ version: string; entries: ChangelogEntry[] } | null>(null);

  useEffect(() => {
    if (platform.kind !== "tauri") return;
    let cancelled = false;
    void Promise.all([platform.getAppVersion(), load()]).then(([version, entries]) => {
      if (cancelled) return;
      const decision = decideWhatsNew(atLaunch.current, version, entries);
      if (decision.kind === "record") setLastSeen(version);
      else if (decision.kind === "show") setShown({ version, entries: decision.entries });
    }, () => { /* no notes is not worth an error on launch */ });
    return () => { cancelled = true; };
  }, [platform, load, setLastSeen]);

  if (shown === null) return null;
  return (
    <WhatsNewDialog
      open
      version={shown.version}
      entries={shown.entries}
      load={load}
      onClose={() => {
        setLastSeen(shown.version);
        setShown(null);
      }}
    />
  );
}
```

- [ ] **Step 4: Mount it.** In `AppShell.tsx` import `{ WhatsNewOnLaunch } from "../changelog/WhatsNewOnLaunch.js"` and render `<WhatsNewOnLaunch />` immediately after `<AppUpdateNotice />` (L883). It renders nothing until it decides to open.

- [ ] **Step 5: Run** `pnpm --filter @cadre/client exec vitest run src/changelog src/components/AppShell` — PASS (AppShell tests run under the web platform, so nothing opens there).

- [ ] **Step 6: Falsify** — replace `atLaunch.current` with `"0.2.23"`, watch the first case fail; restore.

- [ ] **Step 7: Commit**

```bash
git add packages/client/src/changelog/WhatsNewOnLaunch.tsx packages/client/src/changelog/WhatsNewOnLaunch.test.tsx packages/client/src/components/AppShell.tsx
git commit -m "feat(desktop): show what changed on the first launch after an update"
```

---

### Task 10: Settings › About button

**Files:**
- Modify: `packages/client/src/components/settings/AboutSettings.tsx`
- Test: `packages/client/src/components/settings/AboutSettings.test.tsx`

- [ ] **Step 1: Failing test** (append inside the `describe`)

```tsx
  it("opens the full changelog from the What's new button", async () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AboutSettings loadChangelog={async () => [{ version: "0.2.22", date: "2026-10-15", markdown: "Shown from About" }]} />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "What's new" }));
    expect(await screen.findByText("Shown from About")).toBeDefined();
    expect(screen.getByRole("heading", { name: "Changelog" })).toBeDefined();
  });
```

- [ ] **Step 2: Run** `pnpm --filter @cadre/client exec vitest run src/components/settings/AboutSettings.test.tsx` — FAIL.

- [ ] **Step 3: Implement.** Props gain `loadChangelog?: () => Promise<ChangelogEntry[]>` (default `loadChangelog` from `../../changelog/changelog.js`); state `const [whatsNewOpen, setWhatsNewOpen] = useState(false);`. Replace the version line with:

```tsx
      <div className="flex items-center gap-3 text-xs text-muted-foreground">
        <span>{t("settings.about.version")} <span className="font-mono text-foreground">{version}</span></span>
        <Button type="button" variant="outline" size="sm" onClick={() => setWhatsNewOpen(true)}>
          {t("settings.about.whatsNew")}
        </Button>
      </div>
      {whatsNewOpen ? (
        <WhatsNewDialog open load={loadChangelogProp} onClose={() => setWhatsNewOpen(false)} />
      ) : null}
```

(Name the prop's local `loadChangelogProp` via destructuring `loadChangelog: loadChangelogProp = loadChangelog` to avoid shadowing the import.) Mounted only while open so each opening reloads into its own state.

- [ ] **Step 4: Run** — PASS, plus the existing About tests.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/settings/AboutSettings.tsx packages/client/src/components/settings/AboutSettings.test.tsx
git commit -m "feat(desktop): open the changelog from Settings > About"
```

---

### Task 11: Scenarios, e2e, and seeing it

**Files:**
- Modify: `packages/client/src/scenarios/registry.tsx` (after `settings-about-notices`, ~L15575)
- Create: `packages/client/e2e/whats-new.spec.ts`

- [ ] **Step 1: Scenarios**

```tsx
  {
    id: "whats-new-since",
    title: "What's new - after an update",
    description:
      "The first launch of a newer build: the notes of every version since the last one seen, from "
      + "the bundled CHANGELOG.md, with a button to the full history.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return renderComponent(store, controller, <WhatsNewSinceFixture />);
    },
  },
  {
    id: "whats-new-full",
    title: "What's new - from Settings > About",
    description: "Settings › About with the changelog opened from its What's new button.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return (
        <AutoClickText text="What's new">
          {renderComponent(store, controller, <SettingsModal open initialSection="about" onClose={() => {}} />)}
        </AutoClickText>
      );
    },
  },
```

with, near the other scenario-local helpers in the file:

```tsx
/** The since-mode dialog over the real bundled changelog: the two newest entries, as after skipping one update. */
function WhatsNewSinceFixture() {
  const [entries, setEntries] = useState<ChangelogEntry[] | null>(null);
  useEffect(() => { void loadChangelog().then((all) => setEntries(all.slice(0, 2))); }, []);
  if (entries === null) return null;
  return <WhatsNewDialog open onClose={() => {}} version={entries[0].version} entries={entries} />;
}
```

(imports: `WhatsNewDialog`, `loadChangelog`, `type ChangelogEntry`; `useState`/`useEffect` if not already imported.)

- [ ] **Step 2: e2e**

```ts
// packages/client/e2e/whats-new.spec.ts
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * The bundled CHANGELOG.md in a real browser: the `?raw` chunk sits outside this package, so only a
 * real bundle shows the page can fetch it. Stateless; nothing is stored.
 */
test("after an update the dialog shows the newest notes and opens the full history", async ({ page }) => {
  await gotoScenario(page, "whats-new-since");
  await expect(page.getByRole("heading", { name: /^What's new in \d+\.\d+\.\d+$/ })).toBeVisible();
  await page.getByRole("button", { name: "View full changelog" }).click();
  await expect(page.getByRole("heading", { name: "Changelog" })).toBeVisible();
  await expect(page.getByRole("region", { name: "0.1.14" })).toBeVisible();
});

test("Settings > About opens the changelog", async ({ page }) => {
  await gotoScenario(page, "whats-new-full");
  await expect(page.getByRole("heading", { name: "Changelog" })).toBeVisible();
  await expect(page.getByRole("region", { name: "0.2.22" })).toBeVisible();
});
```

- [ ] **Step 3: Run** (start vite on :3100 yourself first, per the repo's Playwright note; make sure no stray :3000 server is up)

```bash
pnpm --filter @cadre/client exec playwright test e2e/whats-new.spec.ts e2e/about-legal.spec.ts
```

Expected: 5 passed.

- [ ] **Step 4: See it.** `pnpm --filter @cadre/client screenshots` (or the single-scenario form in `docs/gui-dev-framework.md`), Read `packages/client/screenshots/whats-new-since*.png` and `whats-new-full*.png`. Check: headings readable, lists render, dialog scrolls, footer buttons visible. Fix before committing.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/scenarios/registry.tsx packages/client/e2e/whats-new.spec.ts
git commit -m "test(desktop): scenarios and e2e for What's new"
```

---

### Task 12: Docs

**Files:**
- Modify: `docs/releasing.md` (Checklist › Before step 1, and the "Release notes" section), `CONTRIBUTING.md` (release section), `docs/user-guide.md`, `CHANGELOG.md` `[Unreleased]` (add the feature)

- [ ] **Step 1: `docs/releasing.md`.**
  - Before › step 1: the entry is **required** for every release, tag or dispatch; heading format `## [x.y.z] — YYYY-MM-DD`; run `pnpm check:changelog <version>` (i.e. `node packages/client/scripts/changelog-cli.mjs check <version>`) before dispatching; for a SHA dispatch the version is `<major>.<minor>.<next run number>` — check `gh run list -R AlayaGear/gear-cadre-releases --workflow release.yml --limit 1 --json number` and add one.
  - Replace "### Release notes" with: the workflow fills both GitHub releases, `latest.json`'s `notes` and the download site from the entry; re-runs rewrite them from the same entry, so editing the GitHub page by hand is overwritten — fix the entry instead and re-run. Keep the security-notes paragraph.
- [ ] **Step 2: `CONTRIBUTING.md`** — mirror the one-paragraph rule (entry before release, the check command).
- [ ] **Step 3: `docs/user-guide.md`** — a short "What's new" subsection: shown once after an update, reopen from Settings › About › What's new; the full list is also at the download site's changelog page.
- [ ] **Step 4: `CHANGELOG.md` `[Unreleased]`** — under a `### Added` in the Unreleased section: "Release notes in the app: shown once after an update, and from Settings › About › What's new. The download page shows them too."
- [ ] **Step 5:** `pnpm check:doc-links` and `pnpm check:changelog` — green.
- [ ] **Step 6: Commit** `docs(desktop): the changelog is written before a release`.

---

### Task 13: Full verification, review, PR, merge, dev pair

- [ ] **Step 1: Suites.** Check binary freshness (`find crates -name '*.rs' -newer crates/target/debug/cadre.exe -not -path '*/target*' -print -quit`); then `pnpm test`, `node --test --test-concurrency=1 packages/client/scripts/*.test.mjs`, `pnpm lint`, `pnpm --filter @cadre/client test:e2e`, `pnpm check:changelog`, `pnpm check:doc-links`. No Rust/Go changed, so the cargo/Go suites are not affected; say so in the PR.
- [ ] **Step 2: Own review** of `git diff origin/main...HEAD` (superpowers:requesting-code-review).
- [ ] **Step 3: Codex review** — pipe the diff (minus `CHANGELOG.md` prose, sent separately as a second prompt asking for factual/format defects) into `codex exec -c model="gpt-5.6-sol" --sandbox read-only -` with an explicit "do not read files" instruction; triage every finding against the source; record confirmed/rejected with reasons.
- [ ] **Step 4: PR** `gh pr create` — body states the review route and findings triage; merge with `gh pr merge --squash` once `mergeable=MERGEABLE`; watch the `main` run.
- [ ] **Step 5: Dev pair** — check live sessions on the dev daemon (`cadre daemon status --state-dir <dir> --json`), then restart the dev client + daemon onto the merged change and say which branch it runs.

---

### Task 14: `gear-cadre-releases` workflow PR (outward — confirm with the user first)

**Files (in a clone of `AlayaGear/gear-cadre-releases`):**
- Modify: `.github/workflows/release.yml`

- [ ] **Step 1:** `version` job's sparse checkout (L290) becomes:

```yaml
          sparse-checkout: |
            packages/client/src-tauri/tauri.conf.json
            packages/client/scripts/changelog.mjs
            packages/client/scripts/changelog-cli.mjs
            CHANGELOG.md
```

and after the version is decided, in the same job:

```yaml
      # **No entry, no release.** Checked before ~20 minutes of builds, against the source being
      # published, so a missing entry fails in seconds with the heading to write.
      - name: The changelog has an entry for this version
        shell: bash
        run: node packages/client/scripts/changelog-cli.mjs check "${{ steps.pick.outputs.version }}"
```

(Use the step id/output the job actually sets — read L300-370.) Tolerate an older source ref that predates the CLI: `if [ -f packages/client/scripts/changelog-cli.mjs ]; then …; else echo "::warning::source predates the changelog check"; fi`.
- [ ] **Step 2:** `publish` job sparse checkout (L967) gains `CHANGELOG.md`; the presence check lists it. In `Compose the manifests`, before the two `update-manifest.mjs` calls:

```bash
          notes_file="$RUNNER_TEMP/notes.md"
          if [ -f packages/client/scripts/changelog-cli.mjs ]; then
            node packages/client/scripts/changelog-cli.mjs notes "$VERSION" --file CHANGELOG.md > "$notes_file"
          else
            : > "$notes_file"
          fi
```

and pass `--notes "$(cat "$notes_file")"` to both `update-manifest.mjs` calls.
- [ ] **Step 3:** `Publish`: replace `notes="CADRE ${version}. …"` with building `$RUNNER_TEMP/release-notes.md` = the entry + a blank line + `---` + `CADRE ${version}. Unsigned by Apple/Microsoft; see the source repository's docs/install.md.`; `publish_to` uses `--notes-file "$RUNNER_TEMP/release-notes.md"` for create and edit.
- [ ] **Step 4:** Both `build-download-site.mjs` calls gain `--changelog CHANGELOG.md` (guarded by the same `-f changelog-cli.mjs` test, so an old source ref still builds).
- [ ] **Step 5:** Validate: `actionlint` if available, else a YAML parse (`node -e "require('yaml')…"` is unavailable — use `gh workflow view` after push to a branch, or `npx --yes @action-validator/cli`). Run the three shell snippets locally against this worktree with `VERSION=0.2.22` and inspect outputs.
- [ ] **Step 6:** Commit, push a branch, open the PR, Codex review of the diff, merge after triage.

---

### Task 15: One-off outward steps (each confirmed with the user before running)

- [ ] **Tags:** for each 0.1.x row of Task 4's table: `git tag -a v0.1.N <sha> -m "CADRE 0.1.N"`; push with `HOME=/c/Users/<you> git push origin v0.1.14 … v0.1.20`.
- [ ] **Past release pages:** for each published version `v` (and `latest` with 0.2.22's entry):

```bash
node packages/client/scripts/changelog-cli.mjs notes "$v" > "$TEMP/notes-$v.md"
printf '\n---\nCADRE %s. Unsigned by Apple/Microsoft; see the source repository'"'"'s docs/install.md.\n' "$v" >> "$TEMP/notes-$v.md"
gh release edit "v$v" -R AlayaGear/gear-cadre-releases --notes-file "$TEMP/notes-$v.md"
```

Dry-run first (print the files, spot-check three), then run; verify with `gh release view v0.2.20 -R AlayaGear/gear-cadre-releases`.
