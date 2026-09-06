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
}

/** Absolute already? POSIX root or a drive letter — the two shapes `normalize` preserves. */
function isAbsolute(path: string): boolean {
  return /^(?:[A-Za-z]:)?[/\\]/u.test(path);
}

/**
 * The absolute path the writer meant, or `undefined` when it cannot be known.
 *
 * A relative path joins the session's cwd, which is the only base a chat gives one. With no cwd
 * there is no base and therefore no answer — `undefined` rather than a guess, because the guess
 * would be "the daemon's own working directory", and that is precisely the resolution the Rust
 * authorizer refuses to perform for exactly this reason.
 *
 * A `..` that climbs past the base is **refused**, and the check is for a surviving `..` segment
 * rather than for the shape of the result. `normalize` keeps such a climb rather than dropping it —
 * deliberately, so that "an escape" stays distinguishable from "an innocuous path" — but it keeps
 * it *after* the leading slash, so `/work` + `../../../../etc/hosts` normalizes to
 * `/../../../etc/hosts`, which is still absolute-shaped and would otherwise have been handed to the
 * daemon as if it were a resolved path.
 */
export function resolveFilePath(ref: FileRef, context: ScopeContext): string | undefined {
  const raw = ref.path;
  if (raw.length === 0) return undefined;
  const joined = isAbsolute(raw)
    ? normalize(raw)
    : context.cwd.length === 0
      ? undefined
      : normalize(`${context.cwd}/${raw}`);
  if (joined === undefined || !isAbsolute(joined)) return undefined;
  return joined.split("/").includes("..") ? undefined : joined;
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
