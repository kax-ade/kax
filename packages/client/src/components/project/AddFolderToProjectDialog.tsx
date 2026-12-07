import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { addFolder } from "../addFolder.js";
import { claimProjectName, type FolderClaim } from "../folderClaims.js";
import { normalizePath } from "../machine-overview.js";
import { useMachineWritable } from "../MachinePermissionIcon.js";
import { DetectedFoldersDialog } from "../machine/DetectedFoldersDialog.js";
import { MoveFolderConfirm } from "../MoveFolderConfirm.js";
import { BrowsePath } from "../BrowsePath.js";
import { Button } from "../ui/button.js";
import { useChatListModel } from "../use-chat-list.js";
import type { ProjectEntry } from "../session-list.js";
import { addableFolders } from "./addableFolders.js";

/** What opens the dialog: the project, and the machine it is on. */
export interface AddFolderTarget {
  entry: ProjectEntry;
  machineId: string;
  machineName: string;
}

const AddFolderContext = createContext<((target: AddFolderTarget) => void) | undefined>(undefined);

/**
 * Holds the one open "Add folder…" dialog **above** the sidebar's keyed groups.
 *
 * Held in the group that offered it, the dialog closed itself mid-add: adding a folder to an
 * *inferred* project registers that project first, which re-keys its group from `cwd:…` to the new
 * project id, and React remounts a re-keyed group with fresh state (found by review).
 */
export function AddFolderHost({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<AddFolderTarget>();
  return (
    <AddFolderContext.Provider value={setTarget}>
      {children}
      {target ? <AddFolderToProjectDialog {...target} onClose={() => setTarget(undefined)} /> : null}
    </AddFolderContext.Provider>
  );
}

/** Open the dialog through the nearest {@link AddFolderHost}; `undefined` outside one. */
export function useOpenAddFolder(): ((target: AddFolderTarget) => void) | undefined {
  return useContext(AddFolderContext);
}

/**
 * **Add a folder to a local project** (#914) -- the local workspace's half of what a shared
 * workspace does by filing a checkout under an org project.
 *
 * Built from the pieces machine settings already uses for the same act, not beside them: the
 * detected-folders list with its filter, sort and grouping; `BrowsePath` for
 * Browse; `MoveFolderConfirm` for taking a folder from a project that keeps others; and `addFolder`,
 * which is where the one-folder-one-project rule is applied for every surface that adds a folder.
 *
 * Stays open across adds, as the detected dialog does: a folder leaves the list once the daemon has
 * filed it, so several can be gathered into one project in one visit.
 */
export function AddFolderToProjectDialog({
  entry,
  machineId,
  machineName,
  onClose,
}: {
  entry: ProjectEntry;
  machineId: string;
  machineName: string;
  onClose: () => void;
}) {
  const t = useT();
  const controller = useController();
  const writable = useMachineWritable(machineId);
  const projects = useSessionState(useShallow((s) => [...s.projects.values()]));
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const workspaceId = useSessionState((s) => s.active.workspaceId);
  const { discovered, entries } = useChatListModel();
  /*
    **The entry as it is now**, not as it was when the dialog opened. An inferred project becomes a
    registered one on the first add, under a new key; following it by its folder keeps the list and
    the next add aimed at the project the reader chose.
  */
  const opened = normalizePath(entry.path ?? "");
  const current = entries.find((candidate) => candidate.key === entry.key)
    ?? entries.find((candidate) => candidate.kind === "registered" && normalizePath(candidate.path ?? "") === opened)
    ?? entry;
  entry = current;
  const folders = useMemo(
    () => addableFolders({ entry, machineId, projects, discovered, sessions }),
    [entry, machineId, projects, discovered, sessions],
  );

  const [browseOpen, setBrowseOpen] = useState(false);
  const [notice, setNotice] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  // Synchronous, per path -- the guard `LocalFoldersSection` explains: a state set would be read
  // from the render that queued the click, and a double click would file one folder twice.
  const inFlight = useRef(new Set<string>()).current;
  const [busy, setBusy] = useState<readonly string[]>([]);
  const [confirm, setConfirm] = useState<{ claim: FolderClaim; path: string }>();
  const parked = useRef<((moved: boolean) => void) | undefined>(undefined);
  const settle = useCallback((moved: boolean) => {
    parked.current?.(moved);
    parked.current = undefined;
    setConfirm(undefined);
  }, []);
  // Closing with the confirm up answers it as a decline, so the parked add finishes.
  useEffect(() => () => settle(false), [settle]);

  const add = useCallback(
    async (path: string) => {
      if (!writable) return;
      const key = normalizePath(path);
      if (inFlight.has(key)) return;
      inFlight.add(key);
      setBusy([...inFlight]);
      setNotice(undefined);
      setError(undefined);
      try {
        const outcome = await addFolder(
          {
            machineId,
            path,
            localProject: {
              ...(entry.kind === "registered" ? { projectId: entry.key } : {}),
              path: entry.path ?? path,
            },
          },
          { projects, org: undefined, workspaceId },
          controller,
          (claim) => new Promise<boolean>((resolve) => {
            parked.current = resolve;
            setConfirm({ claim, path });
          }),
        );
        if (outcome.kind === "added") {
          setNotice(t("project.addFolder.added", { path: outcome.path, project: entry.name }));
        } else if (outcome.kind === "already") {
          setNotice(t("project.addFolder.already", { path, project: entry.name }));
        }
      } catch (err) {
        setError(t("project.addFolder.failed", { path, message: err instanceof Error ? err.message : String(err) }));
      } finally {
        inFlight.delete(key);
        setBusy([...inFlight]);
      }
    },
    [writable, inFlight, machineId, entry, projects, workspaceId, controller, t],
  );

  return (
    <>
      <DetectedFoldersDialog
        machineName={machineName}
        folders={folders}
        writable={writable}
        busy={busy}
        {...(notice === undefined ? {} : { notice })}
        {...(error === undefined ? {} : { error })}
        title={t("project.addFolder.title", { project: entry.name })}
        lead={t("project.addFolder.lead", { machine: machineName })}
        actions={
          <Button variant="outline" size="sm" disabled={!writable} onClick={() => setBrowseOpen(true)}>
            {t("project.addFolder.browse")}
          </Button>
        }
        onAdd={(path) => void add(path)}
        onClose={onClose}
      />
      {browseOpen ? (
        <BrowsePath
          machineId={machineId}
          machineName={machineName}
          select="directory"
          onSelect={(path) => {
            setBrowseOpen(false);
            void add(path);
          }}
          onCancel={() => setBrowseOpen(false)}
        />
      ) : null}
      {confirm ? (
        <MoveFolderConfirm
          path={confirm.path}
          holder={claimProjectName(confirm.claim) ?? ""}
          onCancel={() => settle(false)}
          onConfirm={() => settle(true)}
        />
      ) : null}
    </>
  );
}
