/**
 * Where a path named in a chat actually is, and whether that is inside the work at hand.
 *
 * Two questions, both pure, both stated here rather than in the component that draws the link:
 * *what absolute path did the agent mean*, and *is it in this project*. See
 * `docs/superpowers/specs/2026-09-06-clickable-file-mentions-design.md` §3.
 *
 * The second is the honest half of the deferred permission decision (§6): a file outside the
 * project opens, and says that it is outside. That mark is the only thing standing between "this
 * app opens files from the conversation" and "this app opens any file on the machine without
 * saying so", so it is decided by a function with tests rather than by a component's judgement.
 */

import { usesWindowsPaths, type PathStyle } from "@cadre/protocol";
import { isUnderRoot, normalize } from "../../fs/sandbox.js";
import type { FileRef } from "./filePaths.js";

/** One folder the session's work is legitimately in. */
export interface ScopeRoot {
  readonly kind: "project" | "worktree";
  /** Absolute, on the session's machine. */
  readonly path: string;
}

/**
 * How near the session's own work a path is.
 *
 * Ordered from nearest out, and the order is load-bearing: a worktree is *inside* a project by
 * registration and a cwd is usually inside a worktree, so a classification that took the first
 * matching root would report the outermost one and the mark would be less specific than it could
 * be. {@link classifyPath} tries them nearest-first for that reason.
 */
export type FileScope = "cwd" | "worktree" | "project" | "outside";

export interface ScopeContext {
  /** The session's working directory, absolute on its machine. Empty when unknown. */
  readonly cwd: string;
  /** Every project checkout and worktree on the session's machine. */
  readonly roots: readonly ScopeRoot[];
  /** How that machine spells its paths, from `MachineInfo.pathStyle`. */
  readonly pathStyle?: PathStyle | undefined;
  /**
   * The **session machine's** home directory, from `fs.roots` — and only when that is what the
   * daemon actually answered.
   *
   * Empty when it has not been fetched, when the caller has no controller, **and whenever the answer
   * was a share grant rather than a home**. The last is not pedantry: `fs.roots` answers with the
   * daemon user's home for an owner and with the caller's *first grant* for a scoped caller
   * (`manager.rs`), and those are different things. A grant is a directory a person was given access
   * to; it is not where `~` points. Expanding `~/.cadre/config.json` to `/srv/project/config.json`
   * would let an unrelated file that happens to sit there be confirmed and opened as if the writer
   * had meant it — a wrong answer presented with the same confidence as a right one.
   *
   * So this is left empty in that case and `~/…` renders as prose, which is the same answer the
   * client gave before it knew any home at all: unresolved rather than invented.
   */
  readonly home?: string | undefined;
}

/** Two leading separators: a UNC share, or POSIX's implementation-defined `//`. */
const UNC = /^[/\\]{2}/u;

/** Absolute already? POSIX root or a drive letter — the two shapes `normalize` preserves. */
function isAbsolute(path: string): boolean {
  return /^(?:[A-Za-z]:)?[/\\]/u.test(path);
}

/**
 * The `~`-prefix, and the separator an agent may have written after it.
 *
 * Only `~/` and `~\\` — not a bare `~`, and not `~user/…`. Neither can be resolved with what this
 * client knows, and guessing is the thing `qualifies` already refuses to do.
 */
const TILDE = /^(?:~[\\/]+)(.*)$/u;

/** The absolute path the writer meant, or `undefined` when it cannot be known. */
export function resolveFilePath(ref: FileRef, context: ScopeContext): string | undefined {
  return join(ref.path, context.cwd);
}

/**
 * Join one spelling to one base, or `undefined` when it cannot be done honestly.
 *
 * A `..` that climbs past the base is **refused**, and the check is for a surviving `..` segment
 * rather than for the shape of the result. `normalize` keeps such a climb rather than dropping it —
 * deliberately, so that "an escape" stays distinguishable from "an innocuous path" — but it keeps
 * it *after* the leading slash, so `/work` + `../../../../etc/hosts` normalizes to
 * `/../../../etc/hosts`, which is still absolute-shaped and would otherwise have been handed to the
 * daemon as if it were a resolved path.
 */
function join(raw: string, base: string): string | undefined {
  if (raw.length === 0) return undefined;
  // A UNC path (`\\server\share\x`, `//server/share/x`) is refused, not resolved: `normalize`
  // collapses the leading pair into one separator, and `/server/share/x` is a *different* file - on
  // Windows, a folder at the root of the current drive. The workbench's `cadre://` provider refuses
  // UNC for the same reason (`toUriPath`), so such a path could not be opened anyway.
  if (UNC.test(raw) || (!isAbsolute(raw) && UNC.test(base))) return undefined;
  const joined = isAbsolute(raw)
    ? normalize(raw)
    : base.length === 0
      ? undefined
      : normalize(`${base}/${raw}`);
  if (joined === undefined || !isAbsolute(joined)) return undefined;
  return joined.split("/").includes("..") ? undefined : joined;
}

/**
 * **Every** absolute path a reference could mean, best first, so each can be checked.
 *
 * A single resolution is the wrong shape for a reading problem: the writer may be in a subdirectory
 * of the project (`from src/a.ts, see b.ts`), and the file may be at the project root. This client
 * cannot ask which, so it asks the machine **about each in turn** and takes the first that exists —
 * which is a question the filesystem can answer and this module cannot.
 *
 * The order is nearest-root-first:
 *
 * 1. **absolute** — nothing to join, and the only honest answer for it;
 * 2. **`~/…`** — against the machine's home, which is why this is a list and not a join. It used to
 *    be refused outright ("nothing in this client knows the machine's home directory"); that is no
 *    longer true, `fs.roots` carries one, and `~/.cadre/config.json` alone appears 32 times in one
 *    corpus of transcripts;
 * 3. **relative** — against the session cwd, then against each project/worktree root.
 *
 * Two things this deliberately does **not** do. It never returns a candidate whose base is unknown,
 * because a guessed base is what `cadre-fs` refuses and the refusal would read to the reader as a
 * missing file. And a candidate that climbs past its base is dropped *per base* rather than for the
 * whole reference: `../shared/x.ts` from `/work/cadre/src` is `/work/cadre/shared/x.ts` and is a
 * perfectly good answer, while the same reference from `/work/cadre` resolves to nothing at all.
 *
 * Deduplicated, because the cwd is usually also a root and `fs.stat` should not be asked twice.
 */
export function resolveCandidates(ref: FileRef, context: ScopeContext): string[] {
  const raw = ref.path;
  if (raw.length === 0) return [];
  if (isAbsolute(raw)) {
    const one = join(raw, "");
    return one === undefined ? [] : [one];
  }

  const tilde = TILDE.exec(raw);
  const relatives = tilde === null ? [context.cwd, ...context.roots.map((root) => root.path)] : [];
  const bases = tilde === null ? relatives : [context.home ?? ""];

  const found: string[] = [];
  for (const base of bases) {
    const joined = join(tilde === null ? raw : tilde[1]!, base);
    if (joined !== undefined && !found.includes(joined)) found.push(joined);
  }
  return found;
}

/**
 * Fold case exactly where the session's machine does.
 *
 * Per machine, never per client — the rule `roots.ts` states and the bug (#33) it was written
 * against: a Windows client comparing a Linux machine's paths must not merge `/work/Foo` and
 * `/work/foo`, which are two different directories there.
 */
function folder(context: ScopeContext): (path: string) => string {
  return (path) => (usesWindowsPaths(context.pathStyle, path) ? path.toLowerCase() : path);
}

/**
 * Which of the four a resolved path falls in.
 *
 * Nearest first: cwd, then worktrees, then projects. See {@link FileScope}.
 */
export function classifyPath(absolute: string, context: ScopeContext): FileScope {
  const fold = folder(context);
  const path = fold(normalize(absolute));
  if (context.cwd.length > 0 && isUnderRoot(fold(normalize(context.cwd)), path)) return "cwd";
  for (const kind of ["worktree", "project"] as const) {
    for (const root of context.roots) {
      if (root.kind !== kind) continue;
      if (isUnderRoot(fold(normalize(root.path)), path)) return kind;
    }
  }
  return "outside";
}

/** The folder a path is in — what an "outside" mark names, so the reader knows *where* outside. */
export function containingFolder(path: string): string {
  const normalized = normalize(path);
  const cut = normalized.lastIndexOf("/");
  if (cut < 0) return normalized;
  // A drive root keeps its slash: `C:` alone is "the current directory on C:", not a folder.
  return cut === 0 || /^[A-Za-z]:$/u.test(normalized.slice(0, cut))
    ? normalized.slice(0, cut + 1)
    : normalized.slice(0, cut);
}
