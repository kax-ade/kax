import { normalizePath } from "../machine-overview.js";

/**
 * A folder sessions are running in that no project claims - the "discovered" half of the model.
 *
 * The same set `inferred` entries are built from, but reported **per machine** and separately from
 * the project list, because it answers a different question. The project list asks "what may the
 * window be scoped to", and in a relay workspace the answer is that workspace's projects and nothing
 * else (design 2026-08-21 §2 D3). This asks "which folders on this machine could be registered",
 * which is worth answering in *every* context: a relay machine's unclaimed folders are candidates
 * for a one-click add even though they are never projects (§3.4).
 *
 * Per machine, unlike an inferred entry. `inferred` folds two machines' identical paths into one
 * entry deliberately - two checkouts of a repo are one project on screen - but a folder is
 * registered *on a machine*, so an offer that lost which one would address the wrong box.
 */
export interface DiscoveredFolder {
  machineId: string;
  /** As the machine spells it: the session's own `cwd`, not a normalized form. */
  path: string;
  /** What to call it - the directory's own name, as `machine-overview` derived it. */
  name: string;
  /** How many sessions on this machine are running there. */
  sessionCount: number;
  /**
   * When something last happened in any of those sessions, by the clock the chat list itself sorts
   * on (lastActivityAt). What the detected-folders dialog means by "Last used": a folder
   * with one recent session behind two old ones is recent.
   */
  lastActiveAt: string;
}

/**
 * How the detected-folders dialog arranges its list: a filter, a sort, and a grouping.
 *
 * Pure, and kept apart from the dialog for the reason `modelRows` is kept apart from
 * `ProvidersSection`: the interesting rules -- what counts as a folder's *location* on three
 * platforms, which key a group sorts under -- are testable as functions and would be untestable as
 * JSX.
 */

export type DetectedSort = "sessions" | "recent" | "name";
export type DetectedGroup = "none" | "location" | "parent";

export interface DetectedArrangement {
  /** A substring of the name or the path, case- and separator-insensitive. Empty means everything. */
  query: string;
  sort: DetectedSort;
  group: DetectedGroup;
}

export interface DetectedGroupRows {
  /** The group's heading. Empty for the one group `group: "none"` produces. */
  key: string;
  folders: DiscoveredFolder[];
}

/** Every path here is read with forward slashes; the machine's own spelling is kept for display. */
function slashed(path: string): string {
  return path.replace(/\\/g, "/");
}

/**
 * The disk a path is on, as far as the path itself can say.
 *
 * On Windows that is the drive letter (`C:`), case-folded because `c:\` and `C:/` are one drive and
 * a group per spelling would split what the reader is trying to see together; a UNC path groups
 * under its share, which is the disk in that world. POSIX has no drive letters, so the first
 * component stands in (`/home`, `/tmp`) -- except under the mount-point conventions, `/Volumes/<x>`
 * on macOS and `/mnt/<x>`, `/media/<x>` on Linux, where the disk is one level down and grouping
 * everything under `/Volumes` would say nothing.
 */
export function locationOf(path: string): string {
  const p = slashed(path);
  const drive = /^([A-Za-z]):/.exec(p);
  if (drive) return `${drive[1]!.toUpperCase()}:`;
  const unc = /^\/\/([^/]+)\/([^/]+)/.exec(p);
  if (unc) return `\\\\${unc[1]}\\${unc[2]}`;
  const parts = p.split("/").filter((part) => part !== "");
  if (parts.length === 0) return "/";
  const mounted = parts[0] === "Volumes" || parts[0] === "mnt" || parts[0] === "media";
  return mounted && parts.length >= 2 ? `/${parts[0]}/${parts[1]}` : `/${parts[0]}`;
}

/**
 * The path minus its last component, in the path's own separators -- the heading that puts a
 * folder's siblings together. A top-level folder's parent is its root, spelled `C:` or `/`.
 */
export function parentOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  // A root is its own parent: `/`, and a UNC share (`\\server\share`), which has no directory above
  // it that a path could name. Neither reaches this list -- `registrableFolder` refuses roots -- so
  // this is the function keeping its own promise rather than a case the dialog meets.
  if (trimmed === "") return "/";
  if (/^[\\/]{2}[^\\/]+[\\/][^\\/]+$/.test(trimmed)) return trimmed;
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (cut < 0) return trimmed;
  if (cut === 0) return "/";
  // `C:` rather than `C:/` for a drive's direct children, so the label reads like the drive.
  return trimmed.slice(0, cut);
}

/** A clock that never yields `NaN`, so a comparator built on it stays transitive. */
function time(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

const byPath = (a: DiscoveredFolder, b: DiscoveredFolder): number =>
  normalizePath(a.path).localeCompare(normalizePath(b.path));

const BY: Record<DetectedSort, (a: DiscoveredFolder, b: DiscoveredFolder) => number> = {
  // Busiest first, path breaking ties: the order `buildChatListModel` already emits, restated so a
  // list that was re-sorted by another key can come back to it.
  sessions: (a, b) => b.sessionCount - a.sessionCount || byPath(a, b),
  // Through `time`, not `Date.parse`: a `NaN` difference is falsy, so one unparseable stamp would
  // fall through to the path comparison for some pairs and not others -- a comparator that is not
  // transitive, and a sort whose output depends on the engine. Raised by an independent review.
  recent: (a, b) => time(b.lastActiveAt) - time(a.lastActiveAt) || byPath(a, b),
  name: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || byPath(a, b),
};

const KEY: Record<DetectedGroup, (folder: DiscoveredFolder) => string> = {
  none: () => "",
  location: (folder) => locationOf(folder.path),
  parent: (folder) => parentOf(folder.path),
};

/**
 * Filter, then group, then sort inside each group. Groups are ordered by their key, so `C:` comes
 * before `D:` whatever the folders' counts, and an emptied group is not shown at all.
 */
export function arrangeDetected(folders: readonly DiscoveredFolder[], how: DetectedArrangement): DetectedGroupRows[] {
  const needle = normalizePath(how.query.trim());
  const kept = needle === ""
    ? [...folders]
    : folders.filter((folder) => normalizePath(folder.path).includes(needle) || folder.name.toLowerCase().includes(needle));
  /*
    Bucketed by the *normalized* key, shown under the first spelling met. Two sessions in one
    directory can spell it `C:\Work\x` and `c:/work/y` -- different tools, different casing of the
    drive -- and a `Map` keyed on the raw parent would put siblings under two headings for one
    folder. Raised by an independent review.
  */
  const groups = new Map<string, DetectedGroupRows>();
  for (const folder of kept) {
    const key = KEY[how.group](folder);
    const canonical = normalizePath(key);
    const held = groups.get(canonical);
    if (held) held.folders.push(folder);
    else groups.set(canonical, { key, folders: [folder] });
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, rows]) => ({ key: rows.key, folders: rows.folders.sort(BY[how.sort]) }));
}
