import { normalizePath } from "../machine-overview.js";
import type { DiscoveredFolder } from "../session-list.js";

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
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (cut < 0) return trimmed;
  if (cut === 0) return "/";
  // `C:` rather than `C:/` for a drive's direct children, so the label reads like the drive.
  return trimmed.slice(0, cut);
}

const BY: Record<DetectedSort, (a: DiscoveredFolder, b: DiscoveredFolder) => number> = {
  // Busiest first, path breaking ties: the order `buildChatListModel` already emits, restated so a
  // list that was re-sorted by another key can come back to it.
  sessions: (a, b) => b.sessionCount - a.sessionCount || normalizePath(a.path).localeCompare(normalizePath(b.path)),
  recent: (a, b) => Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt) || normalizePath(a.path).localeCompare(normalizePath(b.path)),
  name: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || normalizePath(a.path).localeCompare(normalizePath(b.path)),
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
  const groups = new Map<string, DiscoveredFolder[]>();
  for (const folder of kept) {
    const key = KEY[how.group](folder);
    const held = groups.get(key);
    if (held) held.push(folder);
    else groups.set(key, [folder]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => normalizePath(a).localeCompare(normalizePath(b)))
    .map(([key, rows]) => ({ key, folders: rows.sort(BY[how.sort]) }));
}
