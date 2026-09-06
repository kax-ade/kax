/**
 * Which words in a chat are file paths.
 *
 * See `docs/superpowers/specs/2026-09-06-clickable-file-mentions-design.md` §2.2. Pure on purpose,
 * for the reason `mentions.ts` gives about its own rules: this decides what a reader is invited to
 * click in the middle of somebody's sentence, and the two ways it can be wrong are both things a
 * user notices immediately — a link over a word that is not a file, or no link over a file. Both
 * belong somewhere a table-driven test can drive them with no store, no socket and no workbench.
 *
 * A tool call needs none of this. `tool-line.ts` reads `file_path` out of the vendor's own input,
 * which is a path by the schema rather than by inspection; the grammar here is only for the three
 * surfaces that carry paths as ordinary words — prose, tool output, and what the human typed.
 */

/**
 * Filenames worth linking with no directory in front of them.
 *
 * An **allow-list, not a "has a dot" test**, and that distinction is the whole reason this table
 * exists: `relay.example.com` is a dotted word and so is `App.tsx`, and `Markdown.tsx` already
 * records what happens to a renderer that cannot tell them apart ("agents label links with
 * filenames constantly"). `com` is not in this table; `tsx` is.
 */
const KNOWN_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "rs", "go", "py", "rb", "java", "kt", "swift",
  "c", "h", "cc", "cpp", "hpp", "cs", "php", "lua", "zig",
  "md", "mdx", "txt", "json", "toml", "yaml", "yml", "xml", "ini", "cfg", "conf", "env",
  "css", "scss", "less", "html", "htm", "svg", "vue", "svelte",
  "sh", "bash", "zsh", "ps1", "bat", "cmd", "sql", "graphql", "proto", "lock", "log",
  "png", "jpg", "jpeg", "gif", "webp", "pdf", "csv", "tsv", "ipynb",
]);

/** Files whose whole name is the name — no extension to key on. */
const KNOWN_NAMES = new Set([
  "Makefile", "Dockerfile", "Cargo.toml", "CLAUDE.md", "AGENTS.md", "README.md", "LICENSE",
  "Justfile", "Procfile", "Gemfile", "Rakefile", "package.json", "tsconfig.json",
]);

/** A scheme and `//`, with a scheme of **two or more** letters — so `C:/work` is not a URL. */
const URL_LIKE = /^[a-z][a-z0-9+.-]+:\/\//iu;

/** Schemes with no `//` that are still not files. */
const OPAQUE_SCHEME = /^(?:mailto|data|javascript|tel|about|blob):/iu;

/** `C:\` or `C:/`, either case. */
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/u;

/** An explicitly rooted path: absolute POSIX, or relative said out loud. */
const ROOTED = /^(?:\/|\.\.?\/)/u;

/**
 * One run of a message: plain text, or a path to render as a link.
 *
 * `text` is the exact source run, so a caller reassembling the segments gets the message back
 * character for character — the property that lets this be applied to a user's own words without
 * rewriting them.
 */
export type PathSegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "path"; readonly text: string; readonly ref: FileRef };

/** A path, and where in it to land. */
export interface FileRef {
  /** The path as written — still relative if that is how it was written. */
  readonly path: string;
  /** 1-based, from a `:42`, `:42:7` or `#L42` suffix. */
  readonly line?: number;
  /** 1-based column, from `:42:7` only. */
  readonly column?: number;
}

/** Characters a path is never cut on, so a candidate is a run of everything else. */
const CANDIDATE = /[^\s"'`<>|*?]+/gu;

/** Punctuation an English sentence puts after a path and does not mean as part of it. */
const TRAILING = /[.,;:!?)\]}]+$/u;
const LEADING = /^[([{]+/u;

/**
 * Is this candidate a file path?
 *
 * Two ways to qualify, and needing *either* rather than both is what makes `App.tsx` and
 * `/etc/hosts` both work while `and/or` works as neither:
 *
 * 1. **the last segment is a known file** — an extension or a name from the tables above;
 * 2. **the path is explicitly rooted** — `/`, `./`, `../` or a drive letter — *and* has a segment
 *    after that root.
 *
 * A bare separator is not enough by itself, which is the rule that matters most in prose:
 * `and/or`, `read/write`, `n/a` and `24/7` all contain one, and all of them appear in agent output
 * far more often than an extensionless file does.
 *
 * **`~/…` is rejected**, deliberately and despite being common. Nothing in this client knows the
 * machine's home directory, and the daemon refuses a path that is not fully qualified
 * (`cadre-fs`'s authorizer: "a relative path is refused, not resolved"), so a `~` link could only
 * ever be a link that always fails. Plain text is the more honest rendering of a path we cannot
 * open.
 */
function qualifies(path: string): boolean {
  if (path.length === 0) return false;
  if (URL_LIKE.test(path) || OPAQUE_SCHEME.test(path)) return false;
  if (/^www\./iu.test(path)) return false;
  if (path.startsWith("~")) return false;
  // Nothing but separators and dots is a cursor, not a file: `/`, `./`, `../`, `...`.
  if (/^[./\\]+$/u.test(path)) return false;

  const segments = path.split(/[/\\]/u).filter((segment) => segment.length > 0);
  const last = segments[segments.length - 1];
  if (last !== undefined && isKnownFile(last)) return true;

  /*
    A rooted path with no recognisable filename needs **two** segments, and the closing tag of an
    HTML element is why. `remarkHtmlAsText` renders markup an agent emitted as literal text, so
    `</b>` reaches this as the candidate `/b` - rooted, one segment, and by the old rule a link. It
    split the very text node the "show embedded HTML as text" rule exists to keep whole.

    Nothing is lost by the tightening: a one-segment absolute path is `/tmp` or `/etc`, which are
    directories, and this opens files. `C:/x` still qualifies, its drive being the first segment.
  */
  const rooted = ROOTED.test(path) || WINDOWS_DRIVE.test(path);
  return rooted && segments.length >= 2;
}

function isKnownFile(segment: string): boolean {
  if (KNOWN_NAMES.has(segment)) return true;
  const dot = segment.lastIndexOf(".");
  // `.env` is a name, not an extension-less dotfile: a leading dot at index 0 leaves no stem, and
  // the table is consulted on what follows it either way.
  if (dot < 0 || dot === segment.length - 1) return false;
  return KNOWN_EXTENSIONS.has(segment.slice(dot + 1).toLowerCase());
}

/** `:42`, `:42:7`, or `#L42` at the end of a candidate. */
const POSITION = /(?::(\d+)(?::(\d+))?|#L(\d+))$/u;

/**
 * Split the position suffix off a candidate.
 *
 * Run **before** the qualification test, so `src/App.tsx:42` is judged as `src/App.tsx`. A Windows
 * drive is not a position: `C:\x` has already had its colon consumed by {@link WINDOWS_DRIVE}, and
 * this pattern requires digits after the colon in any case.
 */
function splitPosition(candidate: string): FileRef {
  const match = POSITION.exec(candidate);
  if (!match) return { path: candidate };
  const path = candidate.slice(0, match.index);
  const line = Number(match[1] ?? match[3]);
  if (!positional(line)) return { path: candidate };
  // **The column is checked as strictly as the line**, which it was not: `file.ts:42:0` and a
  // column of twenty digits (`Number` gives `1e20`, or `Infinity`) both reached the editor as a
  // `startColumn`. A suffix that is not a position is not a reason to throw the *path* away, so an
  // unusable column is dropped and the line kept.
  const column = match[2] === undefined ? undefined : Number(match[2]);
  return column === undefined || !positional(column) ? { path, line } : { path, line, column };
}

/** A 1-based line or column: a positive integer small enough to mean something. */
function positional(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/**
 * Read one word as a path, or `undefined` when it is not one.
 *
 * Exported for the surfaces that already hold a single token — a markdown link's `href`, an inline
 * code span — where splitting a run would be the wrong shape.
 */
export function parseFileRef(candidate: string): FileRef | undefined {
  const trimmed = candidate.trim().replace(LEADING, "").replace(TRAILING, "");
  if (trimmed.length === 0) return undefined;
  const ref = splitPosition(trimmed);
  return qualifies(ref.path) ? ref : undefined;
}

/**
 * A path the vendor's own tool schema named, rather than one found in prose.
 *
 * The grammar above exists to decide whether a *word* is a file, and it is deliberately
 * conservative — `Read(scripts/build)` has no known extension and no explicit root, so
 * {@link parseFileRef} rejects it. That is the right answer for a sentence and the wrong one here:
 * `tool-line.ts` read this value out of a `file_path` field, so it is a file by declaration and
 * there is nothing left to infer.
 *
 * The two refusals that survive are the ones that are not about *whether* it is a file but about
 * whether this client could open it: a URL is not a path, and `~` cannot be resolved without the
 * machine's home directory (see {@link qualifies}).
 */
export function trustedFileRef(path: string): FileRef | undefined {
  const trimmed = path.trim();
  if (trimmed.length === 0) return undefined;
  if (URL_LIKE.test(trimmed) || OPAQUE_SCHEME.test(trimmed) || trimmed.startsWith("~")) {
    return undefined;
  }
  return splitPosition(trimmed);
}

/** Where a path sits in a run of text, half-open as `String.prototype.slice` takes it. */
export interface PathSpan {
  readonly start: number;
  readonly end: number;
  readonly ref: FileRef;
}

/**
 * Every path in a run, by position.
 *
 * Offsets rather than pieces, because the markdown plugin needs to splice mdast nodes at exactly
 * these points and reconstructing them from a list of strings would mean matching the same text
 * twice with two chances to disagree.
 *
 * The trailing punctuation a sentence puts after a path is **outside** the span: `see src/App.tsx.`
 * underlines the file and leaves the full stop as prose, because a link whose underline runs one
 * character past the filename is how a reader learns not to trust the underline.
 */
export function filePathSpans(text: string): PathSpan[] {
  const spans: PathSpan[] = [];
  CANDIDATE.lastIndex = 0;
  for (let match = CANDIDATE.exec(text); match !== null; match = CANDIDATE.exec(text)) {
    const raw = match[0];
    const lead = LEADING.exec(raw)?.[0].length ?? 0;
    const tail = TRAILING.exec(raw.slice(lead))?.[0].length ?? 0;
    const core = raw.slice(lead, raw.length - tail);
    if (core.length === 0) continue;
    const ref = parseFileRef(core);
    if (ref === undefined) continue;
    const start = match.index + lead;
    spans.push({ start, end: start + core.length, ref });
  }
  return spans;
}

/** Split a run of text into plain and path segments — {@link filePathSpans}, cut up. */
export function segmentPaths(text: string): PathSegment[] {
  if (text.length === 0) return [];
  const spans = filePathSpans(text);
  if (spans.length === 0) return [{ kind: "text", text }];
  const segments: PathSegment[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) segments.push({ kind: "text", text: text.slice(cursor, span.start) });
    segments.push({ kind: "path", text: text.slice(span.start, span.end), ref: span.ref });
    cursor = span.end;
  }
  if (cursor < text.length) segments.push({ kind: "text", text: text.slice(cursor) });
  return segments;
}

/** Whether a run holds anything worth splitting — cheap enough to gate a render on. */
export function hasFilePath(text: string): boolean {
  return segmentPaths(text).some((segment) => segment.kind === "path");
}
