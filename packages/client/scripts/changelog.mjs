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
