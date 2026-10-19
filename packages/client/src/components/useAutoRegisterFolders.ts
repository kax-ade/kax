import { useEffect, useRef, useState } from "react";
import type { StoreApi } from "zustand";
import { useController, useSessionState, useStoreApi } from "../react/context.js";
import type { SessionState } from "../store/store.js";
import { importLocalFolders } from "./localFolders.js";
import { normalizePath } from "./machine-overview.js";
import type { DiscoveredFolder } from "./session-list.js";
import { useDiscoveredLocalFolders } from "./workspacePages/StartActions.js";
import { getWorkspaceRoute, useWorkspacePage, type WorkspacePageId } from "./workspacePages/route.js";

/**
 * The key {@link SessionState.autoRegisteredFolders} records a detected folder under.
 *
 * Normalized the way discovery groups folders, because `DiscoveredFolder.path` is whichever session
 * of the group happened to come first: `C:\Work\Notes` one launch, `c:/work/notes` the next. A raw
 * key would read those as two folders, and a project removed by hand would come back.
 */
export function autoRegisterKey(folder: Pick<DiscoveredFolder, "machineId" | "path">): string {
  return JSON.stringify([folder.machineId, normalizePath(folder.path) || folder.path]);
}

/**
 * The detected folders auto-register should act on now: none while the switch is off, and otherwise
 * every one it has not acted on before. Pure, so the rule is testable without a store.
 */
export function foldersToAutoRegister(
  folders: readonly DiscoveredFolder[],
  { enabled, handled }: { enabled: boolean; handled: readonly string[] },
): DiscoveredFolder[] {
  if (!enabled) return [];
  const seen = new Set(handled);
  return folders.filter((folder) => !seen.has(autoRegisterKey(folder)));
}

/**
 * Whether auto-register may act **right now**: switched on, the setup offered and closed, the local
 * workspace connected. Read from the store rather than from a render, because a pass re-asks it
 * before every folder.
 */
function mayAutoRegister(s: SessionState, page: WorkspacePageId | undefined = getWorkspaceRoute()?.page): boolean {
  return s.autoRegisterFolders
    // The Import projects page holds it as the open setup does: the switch there is flipped while
    // folders are being chosen, and acting at once would import every folder under the reader's ticks.
    && page !== "importProjects"
    && (s.quickSetup.state !== "pending" || s.autoRegisterChosen)
    && !s.quickSetupActive
    && s.connection === "connected"
    && s.contexts.get(s.active.contextId)?.kind === "local";
}

/**
 * **Auto register** (`SessionState.autoRegisterFolders`): make every detected local folder a project
 * without an import click, now and whenever a new one is detected.
 *
 * It waits for three things, each for its own reason:
 *
 * - **The setup has been offered.** A fresh install's setup is still `pending` until it is shown, and
 *   while it is open (`quickSetupActive`) its import step is where the switch is: registering first
 *   would leave the person turning off something that had already happened. Once they have set the
 *   switch themselves (`autoRegisterChosen`, e.g. on the home page), a pending setup no longer holds it.
 * - **The local workspace, connected.** Only there are detected folders a thing (the list is empty
 *   in any other context), and a register is a command to the daemon.
 * - **The previous pass.** One at a time, as {@link importLocalFolders} itself is, so a folder is
 *   never sent twice.
 *
 * A pass registers **one folder at a time and re-checks all of that before each**, so turning the
 * switch off, reopening the setup or leaving the local workspace mid-pass stops it at the next
 * folder rather than after the last. Each folder is recorded as handled *before* it is sent, so a
 * refusal or a reload cannot make it a retry loop, and a project removed afterwards is not
 * re-registered behind the person's back.
 */
export function useAutoRegisterFolders(): void {
  const controller = useController();
  const store = useStoreApi();
  const folders = useDiscoveredLocalFolders();
  const enabled = useSessionState((s) => s.autoRegisterFolders);
  const handled = useSessionState((s) => s.autoRegisteredFolders);
  // The open page, so leaving Import projects lets a pass run.
  const page = useWorkspacePage();
  const may = useSessionState((s) => mayAutoRegister(s, page));
  const running = useRef(false);
  // Bumped when a pass ends, so a folder detected *during* it gets its own pass rather than waiting
  // for something unrelated to re-render.
  const [passes, setPasses] = useState(0);

  useEffect(() => {
    if (!may || running.current) return;
    const due = foldersToAutoRegister(folders, { enabled, handled });
    if (due.length === 0) return;
    running.current = true;
    void registerEach(due, store, controller)
      .finally(() => { running.current = false; setPasses((n) => n + 1); });
  }, [controller, enabled, folders, handled, may, store, passes]);
}

async function registerEach(
  due: readonly DiscoveredFolder[],
  store: StoreApi<SessionState>,
  controller: Parameters<typeof importLocalFolders>[2],
): Promise<void> {
  for (const folder of due) {
    const s = store.getState();
    if (!mayAutoRegister(s)) return;
    s.markAutoRegistered([autoRegisterKey(folder)]);
    // The projects as they are now, not as the render that started the pass saw them: an earlier
    // folder of this pass may have registered the repository this one belongs to.
    await importLocalFolders([folder], { projects: [...s.projects.values()], org: s.org }, controller)
      .catch(() => undefined);
  }
}
