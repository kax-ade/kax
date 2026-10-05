import type { ProjectInfo } from "@cadre/protocol";

/**
 * **Local project names** — the one thing the machine's registry has no field for.
 *
 * In a shared workspace a project is a row on the relay: a name, checkouts on any number of machines,
 * members and roles. A local workspace has no relay to hold that row and the machine's registry has
 * no name field at all — `ProjectRegistry::add` calls a project after its root folder's last segment
 * — so a local project could not be named anywhere, and project settings had to offer a permanently
 * disabled rename box with a sentence explaining why.
 *
 * **This holds names and nothing else.** The temptation, and the first version of this file, was to
 * hold the project's *folders* too — the relay's row reduced to one machine. It does not, and the
 * reason is a defect class rather than taste: it made the client re-derive "which folders are in
 * which project" from the listing, in parallel with the sidebar's own derivation, and every way the
 * two could disagree was a bug — a folder on screen but not in the table (unrenameable), a table row
 * nothing on screen matched (a name drifting onto the wrong project), two rows for one project, and
 * a listing that arrived before the machine's id was known dropping every name. The machine's
 * `parentProjectId` registry is already the single writer of membership and the sidebar already
 * reads it there; re-deriving it a second time bought nothing and cost that whole class.
 *
 * So the division of labour is stated once and is narrow: **the daemon owns which folders are in a
 * project; this owns what the project is called.** A name is keyed by the folder it belongs to —
 * the project's root, which is what a `ProjectEntry` is keyed by — and a name whose folder the
 * machine no longer reports is left alone rather than pruned, because a stale string is a few bytes
 * where a prune is a way to lose a name to a listing that arrived too early.
 *
 * No version field and no migration: a document that predates this has no names because there was
 * nowhere to write one, and an unreadable one costs the names rather than the window.
 */

/**
 * A name per **root folder**, keyed `machineId:daemonProjectId` — see {@link folderKey}.
 *
 * Deliberately not the daemon project id alone: the same id on two machines is two folders, and this
 * is a map over folders. Nothing here reads a folder's *children* — a name belongs to a project,
 * which belongs to the root it is named after.
 */
export type LocalProjectNames = Readonly<Record<string, string>>;

/** `machineId:daemonProjectId` — the key a folder is named by, here and in the chat-list model. */
export function folderKey(machineId: string, daemonProjectId: string): string {
  return `${machineId}:${daemonProjectId}`;
}

/**
 * Read the stored names, or `{}` for anything unreadable.
 *
 * Never `undefined`, and never throws. Unlike the settings fields that use an absent key as a
 * version signal (`installedPlugins`, `localKeptFolders`), there is nothing to migrate here and no
 * "never written" state to tell apart: no names and an unreadable map are the same answer — the
 * project is named after its directory — so the empty map is both, and the file stays hand-editable.
 */
export function loadLocalProjectNames(value: unknown): LocalProjectNames {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const names: Record<string, string> = {};
  for (const [key, name] of Object.entries(value)) {
    // A blank name is not a name: the control refuses one, and an older document may hold it. Dropping
    // it here is what keeps every reader from having to test for it.
    if (typeof name !== "string" || name.trim() === "") continue;
    names[key] = name;
  }
  return names;
}

/**
 * The name a project was given, or `undefined` when it has none.
 *
 * Asked with the **root** folder's identity, which is the only thing a name is stored under. Called
 * from the chat list while it is naming a project it is about to list, so the answer is the project's
 * own name and not a folder's.
 */
export function projectName(names: LocalProjectNames | undefined, project: Pick<ProjectInfo, "machineId" | "projectId">): string | undefined {
  return names?.[folderKey(project.machineId, project.projectId)];
}

/** The names with one project named, or the same map when the name is unchanged. */
export function renameLocalProject(names: LocalProjectNames, key: string, name: string): LocalProjectNames {
  if (names[key] === name) return names;
  return { ...names, [key]: name };
}
