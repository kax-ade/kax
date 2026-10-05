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

/**
 * The names without one project's, or the same map when it had none.
 *
 * For a **deleted** project. A name left behind would sit on a root nothing lists until that folder
 * is registered again -- and then name the new project after the one the user deleted. Unlike the
 * stale entries the note on this file leaves alone, this one is removed by the user's own action, so
 * there is no listing it could be racing.
 */
export function forgetLocalProjectName(names: LocalProjectNames, key: string): LocalProjectNames {
  if (names[key] === undefined) return names;
  const next = { ...names };
  delete (next as Record<string, string>)[key];
  return next;
}

/**
 * **The name follows a promotion**: move it from a folder that is no longer the root of its project
 * onto the folder that has just become one.
 *
 * A local project is a root folder and the folders filed under it, and the *name* is keyed by that
 * root. The daemon's registry can change which folder the root **is**, keeping every id:
 * `promote_children` (`ProjectRegistry::remove`, `add_filed`) makes the first folder filed under a
 * departing root the new root, and re-files the rest under it. Both of the ways that happens are
 * ordinary user actions — removing the root folder from a project, and moving a folder that was
 * somebody's root into another project — and in both the project survives under a different key.
 * Without this the name would be stranded on a key nothing is listed under any more: the project
 * would silently come back under its directory's name, having never lost it in any visible way.
 *
 * ## Why this needs no event bookkeeping
 *
 * The daemon announces a promotion as a plain `project.lifecycle{added}` for the promoted folder,
 * and the client is expected to apply an `added` as an upsert (`store.ts`) — there is no
 * "promotion" frame and no id to correlate one on. It does not need one, because the roster the
 * client already holds says what happened: a folder it holds **filed under another project** that
 * arrives with **no parent at all** is the one that was promoted, and the project it was filed
 * under is the one whose root just changed. Both facts are read from state that is already there,
 * which is what keeps this a pure function of one event plus the roster rather than a rule with a
 * frame-to-frame memory to get out of step.
 *
 * The two conditions are each load-bearing:
 *
 *  - **Filed under another project** (`parent_project_id` held): an ordinary re-add of a root
 *    (`add` is idempotent, and a spawn performs it) announces the same folder with no parent, and a
 *    name sitting on it must not be moved onto itself — or, worse, treated as a promotion *of* the
 *    project it is the root of.
 *  - **Arrives with no parent now**: a folder that was merely *moved* under a different project is
 *    also `added` and is also one this roster holds a parent for, and it has not been promoted — it
 *    is now somebody else's folder. Only losing the parent is a promotion.
 *
 * Note that the *parent itself* need not still be in the roster, and must not be required to be:
 * `remove` announces the departing root before the folders it promoted, so the row naming the old
 * root is already gone by the time the heir arrives. That case — the commonest one, and the one the
 * user is watching — is exactly why the old key is read off the child's own `parentProjectId`
 * instead of looked up. See the note on that line.
 *
 * The name is carried **only when the departing key had one**, and the key it left is **dropped**
 * as it goes. That second half is not tidiness: this map cannot tell a name the user chose for the
 * heir from a leftover of the project's *previous* root, so a stranded entry would later be read as
 * "the heir is already named" and block a carry that is now correct. A project whose root walks
 * A -> B -> A must end up named the same at A as it was at B, and only the prune makes that true.
 *
 * Dropping it is safe because the folder it leaves behind is no longer a *root* of anything, and a
 * name is only ever read for a root (`session-list.ts` names the entry a project is listed under).
 * The one thing it forgoes: a folder that leaves a project and is later registered as a project of
 * its own starts from its directory name rather than from the name a previous project of it had.
 */
export function carryPromotedName(
  names: LocalProjectNames,
  roster: readonly Pick<ProjectInfo, "machineId" | "projectId" | "parentProjectId">[],
  promoted: Pick<ProjectInfo, "machineId" | "projectId" | "parentProjectId">,
): LocalProjectNames {
  /*
    **It must have lost its parent to be a promotion.** A folder that was merely *moved* into another
    project is announced as `added` too, and the roster holds it filed under the project it *left* —
    so without this the name of that project would be carried onto a folder that has joined a
    different one, and a folder moving between two named projects would overwrite its own name with
    its old holder's. Losing the parent is the one thing only a promotion does.
  */
  if (promoted.parentProjectId !== undefined) return names;
  const heir = folderKey(promoted.machineId, promoted.projectId);
  if (names[heir] !== undefined) return names;
  /*
    The folder whose departure promoted this one: one the roster still holds **filed under another
    project**. An ordinary re-add of a root (`add` is idempotent, and a spawn performs one) announces
    the same folder with no parent and no parent in the roster, so it is not matched here — and a
    name sitting on it must not be moved onto itself.
  */
  const child = roster.find(
    (candidate) => candidate.machineId === promoted.machineId
      && candidate.projectId === promoted.projectId
      && candidate.parentProjectId !== undefined,
  );
  if (child === undefined) return names;
  /*
    The name is stored under the **root** of the project the child was filed under, and a stored
    `parentProjectId` *is* that root: `add_filed` resolves a parent to its own root before recording
    it (`ProjectRegistry::root_of`), so the filing is one level deep by construction.

    Built from the child's own field rather than looked up in the roster, and that is the whole
    reason this works for a **removal**: the daemon emits `Removed` for the departing root *before*
    the promoted folders, so by the time this runs the parent's row is already gone. Requiring the
    parent to be present would silently exclude the commonest case -- and the one the user is
    watching -- while covering only the move.
  */
  const inherited = names[folderKey(child.machineId, child.parentProjectId!)];
  if (inherited === undefined) return names;
  /*
    The carry and the prune are one write, so the two can never be applied separately: an old key
    left behind is what a later promotion would read as "already named" and skip (see the note on
    this function). `delete` on the copy is why the source key drops while every other name stays.
  */
  const next = { ...names, [heir]: inherited };
  delete (next as Record<string, string>)[folderKey(child.machineId, child.parentProjectId!)];
  return next;
}
