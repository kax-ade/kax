#!/usr/bin/env node
/**
 * Fails if a tracked Markdown file links to a repository path that does not exist, or to a heading
 * anchor that a Markdown file in this repository does not have (#741). The point is that a stale
 * link fails a build rather than a reader: the README and the install guide are the first thing an
 * alpha user reads, and both had been pointing at files that had been deleted.
 *
 * # What it checks
 *
 *  1. **Repo-relative links** in every `git ls-files '*.md'` file: `[text](path)`, `![alt](path)`,
 *     reference definitions (`[id]: path`), and `href`/`src` attributes in inline HTML. The path is
 *     resolved against the linking file's directory (or the repository root for a leading `/`, as
 *     GitHub does) and must exist on disk as a file or a directory.
 *  2. **Anchors**, when the target is a Markdown file (or the link is a bare `#fragment` into the
 *     same file). The fragment must be the GitHub slug of one of that file's headings, or an
 *     explicit `id=`/`name=` in its HTML. GitHub's slugger is reproduced below: lower-case, drop
 *     punctuation except `-` and `_`, spaces become `-`, and repeats get `-1`, `-2`, ….
 *  3. **Links to this repository on github.com** that name a path on a branch
 *     (`https://github.com/AlayaGear/gear-cadre/blob/main/<path>` or `/tree/main/<path>`), which are
 *     repo-relative links in disguise and rot the same way.
 *
 * # What it does not check
 *
 *  - **Any other external URL.** Nothing here touches the network, so the check cannot flake on a
 *    site being slow or down. Issue and PR links (`…/issues/<n>`, `…/pull/<n>`) are not checked
 *    either: a number is not a path.
 *  - **Links inside code** — fenced blocks and inline code spans are skipped, because a path in an
 *    example command is not a link.
 *  - **Line anchors into source files** (`foo.rs#L10`): only the file is checked.
 *  - **Anything under {@link HISTORY}** as a *source* of links. Those directories are dated design
 *    history (see `docs/superpowers/README.md`): a spec links to the tree as it stood the day it
 *    was written, and rewriting it to today's tree would falsify the record. Links *to* them from
 *    current docs are still checked.
 *
 * Exceptions are {@link EXCEPTIONS}: a `[linking file, target, reason]` triple, never a whole file.
 *
 * Usage: `node scripts/check-doc-links.mjs` from the repository root. Exit 1 on any finding.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Directories whose files are dated records; their outbound links are not checked. */
export const HISTORY = ["docs/superpowers/", "docs/reviews/"];

/**
 * Known links that are deliberately left as they are. `[linking file, target as written, why]`.
 * Keep this short: every entry is a link a reader can click and land nowhere.
 */
export const EXCEPTIONS = [];

/**
 * Sources compiled to another place, whose links are written relative to where the output lands.
 * `.apm/instructions/*.instructions.md` compile into the root `CLAUDE.md` / `AGENTS.md`.
 */
export const RESOLVE_FROM_ROOT = [".apm/instructions/"];

const REPO_URL = /^https:\/\/github\.com\/AlayaGear\/gear-cadre\/(?:blob|tree)\/[^/]+\/(.+)$/;

/** GitHub's heading slug (github-slugger), close enough for ASCII and common Unicode headings. */
export function slugify(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

/** Strip inline Markdown from a heading so the slug is computed from the text GitHub renders. */
function headingText(raw) {
  return raw
    .replace(/\s+#+\s*$/, "") // closing hashes
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/`/g, "")
    .replace(/(\*\*|__|\*)/g, "");
}

/**
 * Replace fenced blocks (and, unless `keepInline`, inline code spans) with blanks, keeping line
 * numbers intact. Headings keep their inline code: GitHub slugs `` `crates/` `` as `crates`.
 */
export function stripCode(source, { keepInline = false } = {}) {
  const lines = source.split("\n");
  let fence = null;
  const out = lines.map((line) => {
    const m = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !line.trim().slice(m[1].length).trim()) {
        fence = null;
      }
      return "";
    }
    if (m) {
      fence = m[1];
      return "";
    }
    return keepInline ? line : line.replace(/(`+)(?:(?!\1)[\s\S])*?\1/g, (s) => " ".repeat(s.length));
  });
  return out.join("\n");
}

/** Every heading anchor (and explicit HTML id/name) a Markdown source defines. */
export function anchorsOf(source) {
  const anchors = new Set();
  const seen = new Map();
  const text = stripCode(source, { keepInline: true });
  for (const line of text.split("\n")) {
    const h = line.match(/^\s{0,3}#{1,6}\s+(.*)$/);
    if (h) {
      const base = slugify(headingText(h[1]));
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      anchors.add(n === 0 ? base : `${base}-${n}`);
    }
    for (const m of line.matchAll(/\b(?:id|name)=["']([^"']+)["']/g)) anchors.add(m[1]);
  }
  return anchors;
}

/** `{ line, target }` for every link in a Markdown source, code excluded. */
export function linksOf(source) {
  const links = [];
  const lines = stripCode(source).split("\n");
  lines.forEach((line, i) => {
    const push = (target) => links.push({ line: i + 1, target: target.trim() });
    // Inline links and images. The target is `<...>` or runs to the first unbalanced `)`/space.
    for (const m of line.matchAll(/!?\[(?:[^\[\]]|\[[^\]]*\])*\]\(\s*(<[^>]*>|[^)\s]+(?:\([^)\s]*\)[^)\s]*)*)/g)) {
      push(m[1].replace(/^<|>$/g, ""));
    }
    const def = line.match(/^\s{0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/);
    if (def) push(def[1].replace(/^<|>$/g, ""));
    for (const m of line.matchAll(/\b(?:href|src)=["']([^"']+)["']/g)) push(m[1]);
  });
  return links;
}

/**
 * Resolve one link from `fromFile` (repo-relative). Returns `null` when it is fine or out of scope,
 * or a human-readable reason when it is broken.
 */
export function checkLink(root, fromFile, target, readAnchors) {
  let t = target;
  const repo = t.match(REPO_URL);
  if (repo) t = "/" + repo[1];
  else if (/^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith("//")) return null; // external, mailto:, …
  if (t === "" || t === "#") return null;

  const hashAt = t.indexOf("#");
  const rawPath = hashAt === -1 ? t : t.slice(0, hashAt);
  const fragment = hashAt === -1 ? "" : t.slice(hashAt + 1);
  let filePart = rawPath.split("?")[0];
  try {
    filePart = decodeURIComponent(filePart);
  } catch {
    return `undecodable path \`${rawPath}\``;
  }

  const base = RESOLVE_FROM_ROOT.some((dir) => fromFile.startsWith(dir)) ? "ROOT.md" : fromFile;
  const resolved = filePart === ""
    ? fromFile
    : filePart.startsWith("/")
      ? path.posix.normalize(filePart.slice(1))
      : path.posix.normalize(path.posix.join(path.posix.dirname(base), filePart));
  if (resolved.startsWith("..")) return `\`${rawPath}\` points outside the repository`;
  const abs = path.join(root, resolved);
  if (!existsSync(abs)) return `\`${resolved}\` does not exist`;

  if (fragment && /\.md$/i.test(resolved) && statSync(abs).isFile()) {
    let frag = fragment;
    try {
      frag = decodeURIComponent(fragment);
    } catch {
      /* keep it raw */
    }
    if (!readAnchors(resolved).has(frag.toLowerCase()) && !readAnchors(resolved).has(frag)) {
      return `\`${resolved}\` has no heading for \`#${fragment}\``;
    }
  }
  return null;
}

/** Check every file in `files` (repo-relative). Returns `[{ file, line, target, reason }]`. */
export function checkFiles(root, files, exceptions = EXCEPTIONS) {
  const cache = new Map();
  const readAnchors = (rel) => {
    if (!cache.has(rel)) cache.set(rel, anchorsOf(readFileSync(path.join(root, rel), "utf8")));
    return cache.get(rel);
  };
  const findings = [];
  for (const file of files) {
    if (HISTORY.some((dir) => file.startsWith(dir))) continue;
    const source = readFileSync(path.join(root, file), "utf8");
    for (const { line, target } of linksOf(source)) {
      const reason = checkLink(root, file, target, readAnchors);
      if (!reason) continue;
      if (exceptions.some(([f, t]) => f === file && t === target)) continue;
      findings.push({ file, line, target, reason });
    }
  }
  return findings;
}

function main() {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const files = execFileSync("git", ["ls-files", "-z", "--", "*.md"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean)
    .filter((f) => existsSync(path.join(root, f)));
  const findings = checkFiles(root, files);
  for (const f of findings) console.error(`${f.file}:${f.line}: ${f.target} — ${f.reason}`);
  if (findings.length) {
    console.error(
      `\n${findings.length} broken link(s). Fix the link, or add a [file, target, reason] entry to EXCEPTIONS in scripts/check-doc-links.mjs.`,
    );
    process.exit(1);
  }
  console.log(`checked ${files.length} Markdown files: no broken repo-relative links`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
