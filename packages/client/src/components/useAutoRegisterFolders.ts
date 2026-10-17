import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState, useStoreApi } from "../react/context.js";
import { importLocalFolders } from "./localFolders.js";
import type { DiscoveredFolder } from "./session-list.js";
import { useDiscoveredLocalFolders } from "./workspacePages/StartActions.js";

/** The key {@link SessionState.autoRegisteredFolders} records a detected folder under. */
export function autoRegisterKey(folder: Pick<DiscoveredFolder, "machineId" | "path">): string {
  return JSON.stringify([folder.machineId, folder.path]);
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
 * **Auto register** (`SessionState.autoRegisterFolders`): make every detected local folder a project
 * without an import click, now and whenever a new one is detected.
 *
 * It waits for three things, each for its own reason:
 *
 * - **The setup has been offered.** A fresh install's setup is still `pending` until it is shown, and
 *   while it is open (`quickSetupActive`) its import step is where the switch is: registering first
 *   would leave the person turning off something that had already happened.
 * - **The local workspace, connected.** Only there are detected folders a thing (the list is empty
 *   in any other context), and a register is a command to the daemon.
 * - **The previous pass.** One at a time, as {@link importLocalFolders} itself is, so a folder is
 *   never sent twice.
 *
 * Each folder is recorded as handled *before* it is sent, so a refusal or a reload mid-pass cannot
 * make it a retry loop, and a project removed afterwards is not re-registered behind the person's back.
 */
export function useAutoRegisterFolders(): void {
  const controller = useController();
  const store = useStoreApi();
  const folders = useDiscoveredLocalFolders();
  const enabled = useSessionState((s) => s.autoRegisterFolders);
  const handled = useSessionState((s) => s.autoRegisteredFolders);
  const offered = useSessionState((s) => s.quickSetup.state !== "pending" && !s.quickSetupActive);
  const connected = useSessionState((s) => s.connection === "connected" && s.contexts.get(s.active.contextId)?.kind === "local");
  const projects = useSessionState(useShallow((s) => [...s.projects.values()]));
  const running = useRef(false);
  // Bumped when a pass ends, so a folder detected *during* it gets its own pass rather than waiting
  // for something unrelated to re-render.
  const [passes, setPasses] = useState(0);

  useEffect(() => {
    if (!offered || !connected || running.current) return;
    const due = foldersToAutoRegister(folders, { enabled, handled });
    if (due.length === 0) return;
    running.current = true;
    store.getState().markAutoRegistered(due.map(autoRegisterKey));
    void importLocalFolders(due, { projects, org: store.getState().org }, controller)
      .catch(() => undefined)
      .finally(() => { running.current = false; setPasses((n) => n + 1); });
  }, [connected, controller, enabled, folders, handled, offered, projects, store, passes]);
}
