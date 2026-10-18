import { addFolder, type AddFolderController } from "./addFolder.js";
import type { ClaimSources } from "./folderClaims.js";
import type { DiscoveredFolder } from "./session-list.js";

/**
 * The local workspace's unclaimed folders (#944): which ones it lists, and importing them.
 *
 * Before #944 a local workspace turned every folder a session ran in into a project of its own
 * (`inferred` entries in `buildChatListModel`). It now starts empty and lists what the user created
 * or imported, plus what an upgraded install keeps (`SessionState.localKeptFolders`, filled by the
 * rule in `keptFolders.ts`). "Import all local sessions" registers every discovered folder, which is
 * what auto-import used to do on screen. See {@link importLocalFolders}.
 */

const LIST_NO_FOLDER: ReadonlySet<string> = new Set();
const kept = new WeakMap<readonly string[], ReadonlySet<string>>();

/**
 * What `ChatListInput.inferredFolders` should say for this store's `localKeptFolders`.
 *
 * Memoized on the array's identity so a component passing this to a memoized model does not rebuild
 * it on every render.
 */
export function inferredFoldersFor(keptKeys: readonly string[]): ReadonlySet<string> {
  if (keptKeys.length === 0) return LIST_NO_FOLDER;
  let set = kept.get(keptKeys);
  if (set === undefined) {
    set = new Set(keptKeys);
    kept.set(keptKeys, set);
  }
  return set;
}

/** What one import did, by folder, so the page can say it rather than just stop spinning. */
export interface ImportLocalResult {
  /** Folders that are now a project. Repeats collapse: two folders of one repo register it once. */
  added: { path: string; projectId: string }[];
  /** Folders a project already held. Nothing was sent for these. */
  already: string[];
  failed: { path: string; message: string }[];
}

/**
 * **Import all local sessions**: register every discovered folder, one at a time.
 *
 * Goes through {@link addFolder} like every other add, so #933's rules are the daemon's and not a
 * second copy here. The registry resolves a worktree to its repository and a subfolder to its repo
 * root, and it keeps one folder in one project, so a folder another project holds comes back as
 * `already` rather than a duplicate. With no target project, a local add never has to confirm a
 * move, which is why `confirmMove` answers no: nothing is ever taken from a project.
 *
 * **Idempotent.** A folder that is registered is no longer in `discovered`, so a second run is
 * handed nothing. A caller holding a stale list still sends nothing twice: the claim check finds the
 * project, or the daemon's registry returns the one it holds.
 *
 * Sequential rather than parallel, for the reason `ProjectManager` serialises adds (#933): each add
 * may re-file folders, and the order they are announced in is the order the list should settle in.
 * A failure is recorded and the rest carry on, so one unreadable folder does not stop the import.
 *
 * **`stillLocal` is asked before every folder**, and a no ends the import: the controller sends each
 * add through whatever workspace is active *then*, so a switch to a shared workspace mid-import would
 * otherwise register this machine's folders into it. The folders not reached are reported as failed
 * with `stoppedMessage`, so the result says what did not happen rather than going quiet.
 */
export async function importLocalFolders(
  folders: readonly Pick<DiscoveredFolder, "machineId" | "path">[],
  sources: ClaimSources,
  controller: AddFolderController,
  stop?: { stillLocal: () => boolean; stoppedMessage: string },
): Promise<ImportLocalResult> {
  const result: ImportLocalResult = { added: [], already: [], failed: [] };
  const seen = new Set<string>();
  for (const [index, folder] of folders.entries()) {
    if (stop !== undefined && !stop.stillLocal()) {
      for (const rest of folders.slice(index)) result.failed.push({ path: rest.path, message: stop.stoppedMessage });
      break;
    }
    try {
      const outcome = await addFolder(
        { machineId: folder.machineId, path: folder.path },
        sources,
        controller,
        async () => false,
      );
      if (outcome.kind === "added") {
        const key = `${folder.machineId}:${outcome.projectId}`;
        if (seen.has(key)) result.already.push(folder.path);
        else {
          seen.add(key);
          result.added.push({ path: outcome.path, projectId: outcome.projectId });
        }
      } else if (outcome.kind === "already") {
        result.already.push(folder.path);
      }
    } catch (error) {
      result.failed.push({ path: folder.path, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}
