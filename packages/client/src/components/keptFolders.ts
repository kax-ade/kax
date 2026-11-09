import type { SessionSummary } from "@cadre/protocol";
import { NO_DIRECTORY_KEY, normalizePath, sessionFolder } from "./machine-overview.js";

/**
 * Which folders an upgraded install keeps listing (#944), as a rule over sessions rather than a
 * snapshot of a screen.
 *
 * Before #944 a local workspace listed every folder a session ran in. An install whose settings
 * predate it records the moment it upgraded (`SessionState.localKeptBefore`), and from then on every
 * folder that holds a conversation **last written before that moment** is kept. That is exactly the
 * set it was showing, or would have shown, and it does not depend on when the daemon finishes
 * discovering. That matters: `MirrorDiscovery::start` awaits only the most recent transcripts and
 * hydrates the rest in the background, so a snapshot of the first session list could miss folders
 * the user had.
 *
 * **Kept is sticky.** Once a folder is kept it stays kept, even if its only conversation is later
 * continued and its `modifiedAt` moves past the cutoff. A folder whose first conversation starts
 * after the upgrade is not kept, which is the new default: the user imports it or adds it.
 */

/** The chat-list entry key a local session's unclaimed folder is listed under (`machine-overview`'s `byProject`). */
export function folderEntryKey(session: Pick<SessionSummary, "cwd" | "repoRoot">): string | undefined {
  const folder = normalizePath(sessionFolder(session));
  return folder === "" ? undefined : `${NO_DIRECTORY_KEY}${folder}`;
}

/**
 * The entry keys to add to `kept` for these sessions, or `undefined` when there are none.
 *
 * A session counts when the earlier of the daemon's `modifiedAt` (its transcript's mtime) and
 * `startedAt` is at or before `before`. **The one folder this cannot keep**: its only conversation
 * predates the upgrade, was continued after it, and was first reported by a daemon started after
 * it, so both stamps are late. The folder's sessions are then one import away, not lost.
 *
 * A session that names a project is counted too: keeping its folder changes nothing while the
 * project holds it, and keeps the folder listed if the project is later removed, which is what the
 * install did before #944.
 */
export function keptFolderAdditions(
  sessions: Iterable<Pick<SessionSummary, "cwd" | "repoRoot" | "modifiedAt" | "startedAt">>,
  before: string,
  kept: readonly string[],
): string[] | undefined {
  const cutoff = Date.parse(before);
  if (Number.isNaN(cutoff)) return undefined;
  const held = new Set(kept);
  const added: string[] = [];
  for (const session of sessions) {
    // The earlier of the two. For a discovered conversation `startedAt` is when the daemon first saw
    // it, so a conversation the daemon knew before the upgrade counts even when it was continued
    // after the upgrade but before this client first heard of it, which moves its `modifiedAt` on.
    const at = Math.min(Date.parse(session.modifiedAt ?? session.startedAt), Date.parse(session.startedAt));
    if (Number.isNaN(at) || at > cutoff) continue;
    const key = folderEntryKey(session);
    if (key === undefined || held.has(key)) continue;
    held.add(key);
    added.push(key);
  }
  return added.length === 0 ? undefined : added;
}

/**
 * Whether an upgraded install's kept folders (`SessionState.localKeptFolders`) count: **not once the
 * person has turned Auto register off themselves.** Off means the local workspace holds only what they
 * created or imported, and a kept folder looks exactly like a project. An install whose switch was
 * never touched keeps #944's upgrade behaviour. The list itself is left alone, so turning the switch
 * back on is not a loss.
 */
export function keepsUpgradedFolders(s: { autoRegisterFolders: boolean; autoRegisterChosen: boolean }): boolean {
  return s.autoRegisterFolders || !s.autoRegisterChosen;
}

const NO_KEPT: readonly string[] = [];

/**
 * The kept folders the local workspace lists: {@link keepsUpgradedFolders}'s rule applied. Every
 * reader that turns them into entries (the chat list, the workbench's scope, the scenario harness)
 * goes through this, so the sidebar and the workbench cannot disagree about which folders exist.
 * One empty array, so a memo keyed on the result holds.
 */
export function shownKeptFolders(s: { autoRegisterFolders: boolean; autoRegisterChosen: boolean; localKeptFolders: readonly string[] }): readonly string[] {
  return keepsUpgradedFolders(s) ? s.localKeptFolders : NO_KEPT;
}
