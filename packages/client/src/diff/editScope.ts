import type { ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import { folderName, normalizePath, projectIdForCwd } from "../components/machine-overview.js";
import type { FileDiff } from "./fileEdits.js";

/**
 * Where the files of a turn lie, for the "Edited N files" card.
 *
 * An agent's edits are not all equal to a reader of the turn: a file under the session's folder, or
 * in one of its project's worktrees, is the work, while a scratch script in `/tmp` or a config in
 * somebody's home directory is a side effect. Both stay visible — hiding a write outside the
 * workspace would make the card a less honest record of what the agent did — but only the first
 * kind is counted in the header and listed open.
 *
 * A **checkout** is the session's own folder, the repository it resolved to, its project's main
 * checkout, or any worktree of that project, from the daemon's own listing: a worktree cut with
 * `git worktree add ../x` is beside the repository rather than inside it, which no path pattern
 * could tell from a stranger's folder. A file is shown relative to the innermost checkout holding
 * it, so `.claude/worktrees/x/src/a.ts` reads `src/a.ts`, and the checkout is named once instead.
 */

export interface Checkout {
  /** The folder, as the daemon spelled it. */
  root: string;
  /** What a person calls it: the folder's last segment. */
  name: string;
  /** Daemon-supplied Git checkout data, only when the path is an exact match. */
  git?: Pick<WorktreeInfo, "ref" | "isPrimary">;
}

export interface ScopedFile {
  file: FileDiff;
  /** The path as the row shows it: relative to its checkout, or whole when it has none. */
  display: string;
  /** The checkout holding it; absent for a file outside the workspace. */
  checkout?: Checkout;
  /** Under the operating system's temp directory. Only ever set outside the workspace. */
  temp: boolean;
  /**
   * Inside a checkout, but ignored by its VCS (a `.gitignore` rule, a P4 ignore): build output, a
   * cache, a local scratch file. Folded with the files outside the workspace (owner, 2026-10-21) --
   * a hidden file is *not* treated this way on its name alone, since `.github/` is real work.
   */
  ignored?: boolean;
}

export interface TurnScope {
  /** Files in a checkout, in the turn's order. */
  workspace: ScopedFile[];
  /**
   * Every other file -- outside the workspace, or ignored by its checkout's VCS: the ones outside
   * first, then the ignored ones, then the temp ones, each in turn order.
   */
  outside: ScopedFile[];
  /**
   * The checkouts the workspace files lie in, in first-seen order. One that is not the session's
   * own is worth naming in the header; more than one means the rows are grouped by checkout,
   * because two `README.md`s with their prefixes stripped would otherwise read as one file.
   */
  checkouts: Checkout[];
  /** The checkout the session itself is in, when it is in one. */
  home?: Checkout;
}

export interface ScopeContext {
  cwd?: string;
  repoRoot?: string;
  /** The session's own project, when it names one; otherwise it is recovered from the cwd. */
  projectId?: string;
  /** This machine's projects. */
  projects: readonly ProjectInfo[];
  worktrees: ReadonlyMap<string, WorktreeInfo[]>;
  /** Whether a path, relative to `checkout`, is ignored by that checkout's VCS. Absent: nothing is. */
  isIgnored?: (checkout: Checkout, relative: string) => boolean;
}

/**
 * The temp directories an agent writes scratch files to, on each platform the daemon runs on:
 * `/tmp` and `/var/tmp`, macOS's per-user `/var/folders/…` (also reached through `/private`, which
 * is where `$TMPDIR` resolves), and Windows' `%TEMP%` under `AppData\Local\Temp` or `C:\Windows\Temp`.
 * Matched on a normalized path, so separators and case do not matter.
 */
const TEMP = /^(?:\/private)?\/(?:tmp|var\/tmp|var\/folders)\/|^[a-z]:\/(?:users\/[^/]+\/appdata\/local\/temp|windows\/temp)\//u;

export function isTempPath(path: string): boolean {
  return TEMP.test(`${normalizePath(path)}/`);
}

/** Whether a path names a place on its own, rather than relative to whatever folder ran the call. */
function isAbsolute(path: string): boolean {
  return /^(?:[/\\~]|[A-Za-z]:[/\\])/u.test(path);
}

/** The checkouts a session's edits can belong to; see the header. */
export function sessionCheckouts(context: ScopeContext): Checkout[] {
  const roots: string[] = [];
  if (context.repoRoot) roots.push(context.repoRoot);
  const projectId = context.projectId ?? (context.cwd ? projectIdForCwd(context.cwd, [...context.projects], new Map(context.worktrees)) : undefined);
  const project = projectId === undefined ? undefined : context.projects.find((p) => p.projectId === projectId);
  const worktrees = project ? context.worktrees.get(project.projectId) ?? [] : [];
  // Worktrees only for a project of this machine, which is what `projects` is: the worktree map is
  // every machine's, and an id that is not here says nothing about this session's folders.
  if (project) {
    roots.push(project.path);
    for (const worktree of worktrees) roots.push(worktree.path);
  }
  // The session's own folder is a checkout only when no repository holds it: a session started in
  // `/repo/packages/client` is in `/repo`'s checkout, and naming it a second one would split one
  // checkout's files into two groups.
  if (context.cwd && !roots.some((root) => contains(root, context.cwd!))) roots.push(context.cwd);
  const seen = new Set<string>();
  const checkouts: Checkout[] = [];
  for (const root of roots) {
    const key = normalizePath(root);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const git = project?.vcs?.kind === "git" ? worktrees.find((tree) => normalizePath(tree.path) === key) : undefined;
    checkouts.push({ root: tidy(root), name: folderName(root), ...(git ? { git: { ref: git.ref, isPrimary: git.isPrimary } } : {}) });
  }
  return checkouts;
}

/** `path` is `root` or lies under it. A prefix must end at a boundary: `/w/cadre-fix` is not in `/w/cadre`. */
function contains(root: string, path: string): boolean {
  const [r, p] = [normalizePath(root), normalizePath(path)];
  return r.length > 0 && (p === r || p.startsWith(`${r}/`));
}

/**
 * A path with one `/` between segments and none at the end: the spelling a display is cut from, so
 * the cut lands where {@link contains} matched. `normalizePath` is that and lower case, which is
 * right for comparing and wrong for showing.
 */
function tidy(path: string): string {
  return path.replace(/[\\/]+/gu, "/").replace(/(?<=.)\/$/u, "");
}

/**
 * A relative path joined to the folder the call ran in, `.` and `..` resolved, so a path that climbs
 * out (`../other/x.ts`) is judged by where it lands rather than by how it was written.
 */
function resolveAgainst(folder: string, path: string): string {
  const out = tidy(folder).replace(/\/$/u, "").split("/");
  for (const segment of tidy(path).split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length > 1) out.pop();
    } else {
      out.push(segment);
    }
  }
  return out.join("/") || "/";
}

/** The innermost checkout holding `path`, with the path relative to it. */
function locate(path: string, checkouts: readonly Checkout[]): { checkout: Checkout; display: string } | undefined {
  const best = locateFolder(path, checkouts);
  if (!best || normalizePath(best.root) === normalizePath(path)) return undefined;
  return { checkout: best, display: tidy(path).slice(best.root.length + 1) };
}

export function scopeTurnFiles(files: readonly FileDiff[], context: ScopeContext): TurnScope {
  const checkouts = sessionCheckouts(context);
  const home = context.cwd === undefined ? undefined : locateFolder(context.cwd, checkouts);
  const workspace: ScopedFile[] = [];
  const kept: ScopedFile[] = [];
  const ignoredFiles: ScopedFile[] = [];
  const temp: ScopedFile[] = [];
  const used: Checkout[] = [];
  for (const file of files) {
    // A relative path is relative to the folder the call ran in, which is the session's. Without a
    // folder nobody can say where it is, and a row in no checkout would vanish from a list grouped
    // by checkout, so it is kept outside as written.
    const relative = !isAbsolute(file.path);
    if (relative && !context.cwd) {
      kept.push({ file, display: file.path, temp: false });
      continue;
    }
    const path = relative ? resolveAgainst(context.cwd!, file.path) : file.path;
    const found = locate(path, checkouts);
    if (found && context.isIgnored?.(found.checkout, found.display)) {
      ignoredFiles.push({ file, display: found.display, checkout: found.checkout, temp: false, ignored: true });
    } else if (found) {
      workspace.push({ file, display: found.display, checkout: found.checkout, temp: false });
      if (!used.includes(found.checkout)) used.push(found.checkout);
    } else if (isTempPath(path)) {
      temp.push({ file, display: path, temp: true });
    } else {
      kept.push({ file, display: path, temp: false });
    }
  }
  return { workspace, outside: [...kept, ...ignoredFiles, ...temp], checkouts: used, ...(home ? { home } : {}) };
}

/** The innermost checkout a folder is in, or is. */
function locateFolder(folder: string, checkouts: readonly Checkout[]): Checkout | undefined {
  let best: Checkout | undefined;
  for (const checkout of checkouts) {
    if (contains(checkout.root, folder) && (!best || checkout.root.length > best.root.length)) best = checkout;
  }
  return best;
}
