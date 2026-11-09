// `CHANGELOG.md`, read by machines.
//
// **Dependency-free on purpose.** The release workflow in gear-cadre-releases runs this under plain
// `node` on a sparse checkout that has no `node_modules`, and the app imports it into the page. So it
// imports nothing, not even `node:` modules — the CLI that reads files is `changelog-cli.mjs`.
//
// The format is a convention the file already followed: a version entry starts with exactly
// `## [MAJOR.MINOR.PATCH] — YYYY-MM-DD` (an em dash), newest first. Any other `##` heading -- the
// `[Unreleased]` section, prose sections -- ends the entry above it and is not one itself.

const PART = "(0|[1-9]\\d*)";
const ENTRY = new RegExp(`^## \\[${PART}\\.${PART}\\.${PART}\\] — (\\d{4}-\\d{2}-\\d{2})\\s*$`);
// Looks like a version heading, whether or not it is a well-formed one.
const VERSIONISH = /^\s{0,3}#{1,6}\s*\[?v?\d+\.\d+\.\d+/;
// A fence is at most 3 spaces of indent, then ``` or ~~~; it closes only with the marker that opened it.
const FENCE = /^ {0,3}(```|~~~)/;

/** The marker of the fence open after `line` (`null` = none), given the one open before it. */
function fenceAfter(line, open) {
  const m = FENCE.exec(line);
  if (!m) return open;
  if (open === null) return m[1];
  return m[1] === open ? null : open;
}

const normalize = (text) => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");

/** @returns {{ version: string, date: string, markdown: string }[]} newest first, as written */
export function parseChangelog(text) {
  const entries = [];
  let current = null;
  let open = null;
  for (const line of normalize(text).split("\n")) {
    const inFence = open !== null;
    open = fenceAfter(line, open);
    if (!inFence && open === null && line.startsWith("## ")) {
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
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function isVersion(value) {
  return typeof value === "string" && new RegExp(`^${PART}\\.${PART}\\.${PART}$`).test(value);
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
  let open = null;
  let openedAt = 0;
  // The entry being read, so an empty one and a stray `##` inside one can be named.
  let entry = null;
  const closeEntry = () => {
    if (entry !== null && !entry.hasText) problems.push(`line ${entry.line}: ${entry.version} has no notes`);
    entry = null;
  };
  normalize(text).split("\n").forEach((line, index) => {
    const inFence = open !== null;
    open = fenceAfter(line, open);
    if (!inFence && open !== null) openedAt = index + 1;
    if (entry !== null && line.trim() !== "") entry.hasText ||= inFence || open !== null || !line.startsWith("## ");
    if (inFence || open !== null) return;
    const bracketed = line.startsWith("## [") && !line.startsWith("## [Unreleased]");
    if (!bracketed && !VERSIONISH.test(line)) {
      // Any other `##` ends the entry above it for every reader of this file (`parseChangelog`), so
      // inside the entries it silently drops what follows: usually a `## Fixed` meant as `### Fixed`.
      if (entry !== null && line.startsWith("## ")) {
        problems.push(`line ${index + 1}: "${line}" ends ${entry.version}'s entry and hides what follows; use "#${line}"`);
        entry.hasText = true;
      }
      return;
    }
    closeEntry();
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
    entry = { version, line: index + 1, hasText: false };
  });
  closeEntry();
  if (open !== null) problems.push(`line ${openedAt}: code fence opened here is never closed`);
  return problems;
}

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

/** Bold and em over already-escaped text that holds no link and no code span. */
function emphasis(escaped) {
  return escaped
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w*])[*_]([^*_\s][^*_]*?)[*_](?=[^\w*]|$)/g, "$1<em>$2</em>");
}

const LINK = /\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g;

/** Links are split out like code spans: the label is formatted, the URL is inserted untouched. */
function inline(text) {
  return text
    .split(/(`[^`]*`)/)
    .map((part, i) => {
      if (i % 2 === 1) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      // Each link becomes an opaque token (private-use chars + index) so emphasis can span it but
      // never see its href; the finished <a> is substituted back afterwards.
      const done = [];
      const escaped = escapeHtml(part.replace(/[]/g, "")).replace(LINK, (_, label, url) => {
        done.push(/^https?:\/\//i.test(url) ? `<a href="${url}" rel="noopener">${emphasis(label)}</a>` : emphasis(label));
        return `${done.length - 1}`;
      });
      return emphasis(escaped).replace(/(\d+)/g, (_, n) => done[Number(n)]);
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
    const opener = FENCE.exec(line);
    if (opener) {
      const body = [];
      i++;
      while (i < lines.length && fenceAfter(lines[i], opener[1]) !== null) body.push(lines[i++]);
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
