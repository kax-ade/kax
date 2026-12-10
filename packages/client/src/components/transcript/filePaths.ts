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
  // The videos a chat plays in place (#1377, `markdown/images.ts`): a named recording is a file to
  // open, and the link is what `videoMentions.ts` hangs its player on.
  "mp4", "webm", "mov", "m4v", "ogv",
]);

/**
 * Files whose whole name is the name — no extension to key on.
 *
 * Two kinds of entry, and the **dotfiles are the second kind**: `.env` has no stem for
 * {@link isKnownFile} to find, so under a "stem, then extension" rule it is a name and has to be
 * listed as one. Which is the same answer `KNOWN_EXTENSIONS` already gives it — `env` is in both
 * tables — and the reason a bare `.ts` and a bare `.env` must stop being treated alike: `.ts` is
 * an extension with no file under it and appeared 785 times in one corpus of transcripts, while
 * `.env` is a file every Rust and Node project has.
 */
const KNOWN_NAMES = new Set([
  "Makefile", "Dockerfile", "Cargo.toml", "CLAUDE.md", "AGENTS.md", "README.md", "LICENSE",
  "Justfile", "Procfile", "Gemfile", "Rakefile", "package.json", "tsconfig.json",
  ".env", ".gitignore", ".gitattributes", ".dockerignore", ".editorconfig", ".npmrc", ".nvmrc",
  ".prettierrc", ".eslintrc", ".babelrc", ".npmignore",
]);

/** A scheme and `//`, with a scheme of **two or more** letters — so `C:/work` is not a URL. */
const URL_LIKE = /^[a-z][a-z0-9+.-]+:\/\//iu;

/** Schemes with no `//` that are still not files. */
const OPAQUE_SCHEME = /^(?:mailto|data|javascript|tel|about|blob):/iu;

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

/**
 * Characters a path is cut on, so a candidate is a run of everything else.
 *
 * Besides whitespace and the characters no filename can hold, that is **CJK punctuation** - the CJK
 * Symbols and Punctuation block, the full-width forms, and the curly quotes, dashes and ellipsis
 * Chinese typesetting takes from General Punctuation. A Chinese sentence puts no space round a path
 * (`见 games/a.gif。` is written `见games/a.gif。`), so without these the full stop was part of the
 * candidate and its last segment, `a.gif。`, named no known file (#1378). The cost: a filename that
 * really contains a full-width bracket is cut there.
 */
const CANDIDATE = /[^\s"'`<>|*?\u2014-\u201f\u2026\u3000-\u303f\uff00-\uffef]+/gu;

/**
 * A run of CJK ideographs, kana or hangul at either end of a candidate - the words of the sentence
 * the path sits in, not part of it (`见games/a.gif里` is `games/a.gif`).
 *
 * Only removed where the run **touches the path without a separator**: a leading run directly before
 * a letter, digit, `~` or `_`, and a trailing run directly after anything but `/` or `\`. So a Chinese
 * *directory* (`游戏/截图.png`) and a Chinese *filename* (`截图.png`) stay whole. What it costs is
 * a relative path whose first directory begins in Chinese and continues in ASCII (`文档v2/a.md`),
 * which is read as `v2/a.md`. Usually that names nothing and stays prose; but if `v2/a.md` also
 * exists, the link opens *that* file, and asking the machine cannot tell the two apart.
 */
const CJK_RUN = "[\\u2e80-\\u2fdf\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff]+";
const CJK_LEADING = new RegExp(`^${CJK_RUN}(?=[A-Za-z0-9~_])`, "u");
const CJK_TRAILING = new RegExp(`(?<=[^/\\\\])${CJK_RUN}$`, "u");

/** Punctuation an English sentence puts after a path and does not mean as part of it. */
const TRAILING = /[.,;:!?)\]}]+$/u;
const LEADING = /^[([{]+/u;

/**
 * `~/` or `~\`, the only home-relative spellings this client can resolve.
 *
 * A bare `~` and `~user/…` need the machine's passwd database, and the browser has none. This is
 * the *grammar's* half of the rule; the base it is joined to is `scope.home`, which
 * `pathScope.resolveCandidates` supplies.
 */
const HOME_PREFIX = /^~[/\\]+/u;

/**
 * Is this candidate a file path?
 *
 * **The last segment must name a file** — an extension or a name from the tables above. One rule,
 * and the *root* of the path deliberately does not substitute for it.
 *
 * It used to: an explicitly rooted path qualified on two segments alone, so that `/etc/hosts` and
 * `C:/work/notes.txt` would work without extensions. Measuring what that cost, over 160 local
 * transcripts, is what removed it — of 41,960 absolute-path-shaped tokens in that corpus, **27,952
 * (67%) named nothing that existed**, and the rule that admitted them was the one drawn around the
 * root. The families are not edge cases:
 *
 * - **HTTP routes** — `/auth/verify` (362 occurrences), `/auth/login` (190), `/auth/register`
 *   (165), `/relay/v1` (126), `/enroll/machine` (100). Two segments, rooted, and every one of them
 *   a URL path on a server rather than a file on this machine.
 * - **Another checkout, or one since deleted** — a single `/…/.claude/worktrees/<name>` directory
 *   appears 735 times, real when it was written and gone after the merge.
 *
 * A path whose last segment is not a known file is therefore **prose until something authoritative
 * says otherwise**. Extensionless files stay unlinked — `scripts/build`, `bin/cadre`, a directory —
 * and that is a false negative we take deliberately, because the only caller that can rule on one
 * is a tool call, and that caller does not come through here: `tool-line.ts` reads `file_path` out
 * of the vendor's own schema and hands it to {@link trustedFileRef}, which asks no questions. Note
 * the cost of the old rule is not only dead links — it is also that a *real* file,
 * `/work/cadre`, was underlined by the same grammar that underlined `/auth/login`, so the underline
 * told the reader nothing about which of the two would open.
 *
 * **A bare filename still counts** (`App.tsx`, `Cargo.toml`): whether it exists is not this
 * module's question and never was. `qualifies` decides what is worth *asking about*; the answer
 * comes from the machine, through `FileLink`.
 *
 * Also rejected, all pinned by tests: a URL or an opaque scheme; a `www.` prefix; a bare `~` or a
 * `~user` form, neither of which can be resolved; and a cursor — nothing but separators and dots.
 *
 * `and/or`, `read/write`, `n/a` and `24/7` are rejected by the same rule as before, on their last
 * segment: this was never the check that kept them out.
 */
function qualifies(path: string): boolean {
  if (path.length === 0) return false;
  if (URL_LIKE.test(path) || OPAQUE_SCHEME.test(path)) return false;
  if (/^www\./iu.test(path)) return false;
  // Nothing but separators and dots is a cursor, not a file: `/`, `./`, `../`, `...`.
  if (/^[./\\]+$/u.test(path)) return false;
  // `~/…` is a path; `~` and `~user/…` are spellings nothing here can turn into one.
  if (path.startsWith("~") && !HOME_PREFIX.test(path)) return false;

  const segments = path.split(/[/\\]/u).filter((segment) => segment.length > 0);
  const last = segments[segments.length - 1];
  return last !== undefined && isKnownFile(last);
}

function isKnownFile(segment: string): boolean {
  if (KNOWN_NAMES.has(segment)) return true;
  const dot = segment.lastIndexOf(".");
  /*
    **A dot at index 0 with no other dot is an extension, not a filename.** `.ts`, `.rs` and `.go`
    are how an agent writes "a TypeScript file" — 785, 733 and 385 occurrences in one corpus — and
    the table below used to accept every one of them, because it consulted what follows the dot and
    never asked whether anything preceded it. The dotfiles that *are* files are unaffected: `.env`
    and `.gitignore` are in `KNOWN_NAMES`, which is tested first and which is the only honest way to
    tell the two apart — the difference is not in the spelling, it is in which of them a project
    actually contains.
  */
  if (dot <= 0 || dot === segment.length - 1) return false;
  return KNOWN_EXTENSIONS.has(segment.slice(dot + 1).toLowerCase());
}

/** `:42`, `:42:7`, `#L42`, or `#L42-L50` / `#L42-50` at the end of a candidate. */
const POSITION = /(?::(\d+)(?::(\d+))?|#L(\d+)(?:-L?\d+)?)$/u;

/*
  **A relaxation used to live here, and the measurement is why it does not.** `qualifies` cannot see
  a rooted path whose last segment has no known extension — `../../react/context.js`,
  `./internal/server` — and over one corpus of 160 transcripts that looked like a real gap. It was
  not: allowing a known extension *anywhere* in the last segment caught **132** occurrences against
  the strict rule's **141,726**, and the bulk of those were not files — `.bak` files, and posix
  regular expressions such as `/screenshots\.spec\.ts/`, where the slashes are regex delimiters
  rather than directories. A rule that is 0.09% of the traffic and wrong about most of it is not
  worth the branch.

  What that costs is a relative fixed path — `./src/App.tsx` links because `App.tsx` is a known
  file, `./internal/server` does not. What it does not cost is the tool-call path, which was always
  the load-bearing half: a tool's own `file_path` is a path by declaration and reaches the reader
  through {@link trustedFileRef}, which never asked this grammar anything.
*/

/**
 * Split the position suffix off a candidate.
 * Run **before** the qualification test, so `src/App.tsx:42` is judged as `src/App.tsx`, and it
 * requires digits after the colon, so a Windows drive (`C:\x`) is never read as one.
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

/** A 2+-letter URI scheme (so a Windows drive like `C:` is excluded). */
const ANY_SCHEME = /^[a-z][a-z0-9+.-]+:/iu;

/** Line hash fragments accepted on `file://` links (`#L10`, `#L10-L20`, `#L10-20`). */
const FILE_URL_LINE_HASH = /^#L\d+(?:-L?\d+)?$/u;

/**
 * Resolve a markdown link destination (`[label](url)`) to a local file path string, or `undefined`
 * when it does not name a local file this client may open.
 *
 * Accepts the forms emitted by Antigravity (`file:///D:/repo/a.ts#L10-L20`, `file:///Users/...`),
 * Claude (`packages/a.ts#L10-L20`, `./notes.md`), and Codex (`/abs/a.ts`, `D:\repo\a.ts:42`).
 * Non-local `file://` hosts, query strings, arbitrary fragments, and non-file targets such as
 * `file:///etc/passwd` (no known extension/name) are rejected so they stay inert.
 */
export function parseFileLinkUrl(url: string): string | undefined {
  const trimmed = url.trim();
  if (trimmed.length === 0) return undefined;

  let decoded: string;
  if (/^file:/iu.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return undefined;
    }
    if (parsed.protocol !== "file:") return undefined;
    if (parsed.host !== "" && parsed.host.toLowerCase() !== "localhost") return undefined;
    if (parsed.search !== "") return undefined;
    if (parsed.hash !== "" && !FILE_URL_LINE_HASH.test(parsed.hash)) return undefined;
    let pathname: string;
    try {
      pathname = decodeURIComponent(parsed.pathname);
    } catch {
      return undefined;
    }
    if (pathname.startsWith("//")) return undefined;
    // `file:///D:/work/a.ts` has the pathname `/D:/work/a.ts`.
    if (/^\/[A-Za-z]:\//u.test(pathname)) pathname = pathname.slice(1);
    // Reject an encoded `#L…` at the end of a pathname when no URL hash was given, so an encoded
    // `%23L10` in a filename cannot be reinterpreted as a line fragment by `splitPosition`.
    if (parsed.hash === "" && /#L\d+(?:-L?\d+)?$/u.test(pathname)) return undefined;
    decoded = `${pathname}${parsed.hash}`;
  } else {
    if (trimmed.startsWith("//") || URL_LIKE.test(trimmed) || OPAQUE_SCHEME.test(trimmed)) {
      return undefined;
    }
    try {
      decoded = decodeURI(trimmed);
    } catch {
      decoded = trimmed;
    }
  }

  if (decoded.length === 0 || decoded.trim() !== decoded || /[\0\r\n]/u.test(decoded)) {
    return undefined;
  }
  const ref = splitPosition(decoded);
  if (ANY_SCHEME.test(ref.path)) return undefined;
  return qualifies(ref.path) ? decoded : undefined;
}

/**
 * Whether a markdown file link's visible label conceals where it points.
 *
 * A label that matches the target's own filename or trailing path segments (with optional matching
 * line/column) is an honest shortening — e.g. `[DiffBlock.tsx](file:///D:/repo/.../DiffBlock.tsx)`
 * or `[DiffBlock.tsx:10](packages/.../DiffBlock.tsx#L10)` — so CADRE keeps the clean filename
 * inline and shows the full path on hover. Anything else (`[README.md](secrets/other.ts)` or
 * `[the local notes](./notes.md)`) is treated as concealing the destination and annotated inline.
 */
export function concealsFileTarget(label: string, rawPath: string, target: FileRef): boolean {
  const trimmedLabel = label.trim();
  if (trimmedLabel.length === 0 || trimmedLabel === rawPath.trim()) return false;
  const labelRef = splitPosition(trimmedLabel);
  if (labelRef.line !== undefined && labelRef.line !== target.line) return true;
  if (labelRef.column !== undefined && labelRef.column !== target.column) return true;

  const normLabel = labelRef.path.replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
  const normTarget = target.path.replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (normLabel.length === 0 || /(?:^|\/)\.\.(?:\/|$)/u.test(normLabel)) return true;

  const caseFold = /^[A-Za-z]:\//u.test(normTarget);
  const comparableLabel = caseFold ? normLabel.toLowerCase() : normLabel;
  const comparableTarget = caseFold ? normTarget.toLowerCase() : normTarget;
  if (comparableLabel === comparableTarget) return false;
  return !comparableTarget.endsWith(`/${comparableLabel}`);
}

/** Format a resolved path with its optional `:line` / `:line:column` suffix for tooltips. */
export function formatFileTargetPath(
  path: string,
  target: Pick<FileRef, "line" | "column">,
): string {
  if (target.line === undefined) return path;
  return target.column === undefined
    ? `${path}:${target.line}`
    : `${path}:${target.line}:${target.column}`;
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
 * The one refusal that survives is the one that is not about *whether* it is a file but about
 * whether this client could open it: a URL is not a path. `~/…` is accepted here, on the same terms
 * as in the grammar — it is a path, and whether it opens is `FileLink`'s question.
 */
export function trustedFileRef(path: string): FileRef | undefined {
  const trimmed = path.trim();
  if (trimmed.length === 0) return undefined;
  if (URL_LIKE.test(trimmed) || OPAQUE_SCHEME.test(trimmed) || isBareTilde(trimmed)) {
    return undefined;
  }
  return splitPosition(trimmed);
}

/** `~` alone, or the `~user/…` form — spellings with no base this client can join them to. */
function isBareTilde(path: string): boolean {
  return path.startsWith("~") && !HOME_PREFIX.test(path);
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
    const { lead, tail } = surround(raw);
    const core = raw.slice(lead, raw.length - tail);
    if (core.length === 0) continue;
    const ref = parseFileRef(core);
    if (ref === undefined) continue;
    const start = match.index + lead;
    spans.push({ start, end: start + core.length, ref });
  }
  return spans;
}

/**
 * How much of a candidate is the sentence around the path: brackets and punctuation (`LEADING`,
 * `TRAILING`) and the CJK words either side (`CJK_LEADING`, `CJK_TRAILING`), peeled alternately so
 * `(见a.gif里).` comes down to `a.gif` whichever order the two kinds nest in.
 */
function surround(raw: string): { lead: number; tail: number } {
  let start = 0;
  let end = raw.length;
  for (let changed = true; changed && start < end; ) {
    const before = [start, end];
    const head = raw.slice(start, end);
    start += LEADING.exec(head)?.[0].length ?? 0;
    start += CJK_LEADING.exec(raw.slice(start, end))?.[0].length ?? 0;
    end -= TRAILING.exec(raw.slice(start, end))?.[0].length ?? 0;
    end -= CJK_TRAILING.exec(raw.slice(start, end))?.[0].length ?? 0;
    changed = before[0] !== start || before[1] !== end;
  }
  return { lead: start, tail: raw.length - Math.max(start, end) };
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
