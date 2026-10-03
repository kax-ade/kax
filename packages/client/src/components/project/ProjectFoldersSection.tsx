import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderPlus, Folder, X } from "lucide-react";
import { useController, useSessionState, useStoreApi } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { addFolder } from "../addFolder.js";
import { removeFolder } from "../removeFolder.js";
import { claimProjectName, type FolderClaim } from "../folderClaims.js";
import { normalizePath } from "../machine-overview.js";
import { useMachineWritable } from "../MachinePermissionIcon.js";
import { MoveFolderConfirm } from "../MoveFolderConfirm.js";
import { Button } from "../ui/button.js";
import { FOCUS_RING } from "../ui/focus.js";
import { HIT_TARGET_24 } from "../ui/hit-target.js";
import { SECTION_LABEL } from "../ui/typography.js";
import type { ProjectEntry } from "../session-list.js";
import { AddFolderToProjectDialog } from "./AddFolderToProjectDialog.js";
import { FolderAdder } from "./FolderAdder.js";
import { projectFootprint, type FootprintFolder } from "./projectFootprint.js";
import { canWrite } from "./addProjectTarget.js";
import { useActiveWorkspace } from "../use-active-workspace.js";

/**
 * **A project's folders, on this machine and on every other** -- the edit panel's answer to "where is
 * this project".
 *
 * Two halves, and only the first is editable:
 *
 * - **This machine** -- the folders the panel can act on: add one (typed, browsed, or, in the local
 *   workspace, picked from the folders sessions have run in), remove one. Every add goes through
 *   {@link addFolder} and every remove through {@link removeFolder}, the same two functions machine
 *   settings and "Add folder…" use, so the one-folder-one-project rule and the two-record removal
 *   (daemon project and org checkout) apply here exactly as they do there.
 * - **Other machines** -- read-only, grouped under each machine's name. A folder is registered with
 *   the daemon of the machine it is on, and acting on another box's registry from here would be a
 *   second, quieter route to a write that machine's own settings page already gates and explains. The
 *   list is here so the whole footprint is on one screen; the change is made from that machine.
 *
 * The folders are read from the entry as it is now (see `projectFootprint`), so an add or a remove
 * lands in the list as soon as the daemon's lifecycle event or the next `GET /org` does, rather than
 * being mirrored into local state that could disagree with it.
 */
export function ProjectFoldersSection({
  entry,
  machineId,
  machineName,
}: {
  entry: ProjectEntry;
  /** The machine this panel calls "this machine". `undefined` when there is none to act on. */
  machineId: string | undefined;
  machineName: string | undefined;
}) {
  const t = useT();
  const controller = useController();
  const store = useStoreApi();
  const localContext = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind === "local");
  const machines = useSessionState((s) => s.machines);
  const machineNames = useSessionState((s) => s.machineNames);
  const machineWritable = useMachineWritable(machineId ?? "");
  const workspace = useActiveWorkspace();
  /*
    Two permissions, and both are needed. The machine's (`useMachineWritable`) gates the daemon side;
    a workspace project's folders are also checkout rows the relay keeps, which a viewer may not
    write. Checking only the machine would let a viewer unregister the folder on the machine before
    the relay refused to drop the checkout -- leaving the two records disagreeing. A local project
    has no relay record, so only the machine is asked.
  */
  const writable = machineWritable && (entry.orgProject === undefined || canWrite(workspace.role));
  const nameOf = (id: string) => machines.get(id)?.name ?? machineNames[id] ?? id;
  const online = (id: string) => machines.get(id)?.online !== false && machines.has(id);

  const footprint = useMemo(
    () => projectFootprint(entry, machineId, { localSeed: localContext }),
    [entry, machineId, localContext],
  );
  // Adding needs a project record or a folder to make one from: "Not in project" has neither.
  const canAdd = machineId !== undefined && writable && entry.kind !== "none"
    && (entry.orgProject !== undefined || localContext);

  const [path, setPath] = useState("");
  const [notice, setNotice] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [detectedOpen, setDetectedOpen] = useState(false);
  // Synchronous, per path: a state set is read from the render that queued the click, so a double
  // click would file one folder twice (`LocalFoldersSection`'s guard).
  const inFlight = useRef(new Set<string>()).current;
  const [busy, setBusy] = useState<readonly string[]>([]);
  const [confirm, setConfirm] = useState<{ claim: FolderClaim; path: string }>();
  const parked = useRef<((moved: boolean) => void) | undefined>(undefined);
  const settle = useCallback((moved: boolean) => {
    parked.current?.(moved);
    parked.current = undefined;
    setConfirm(undefined);
  }, []);
  // Leaving the panel with the confirm up answers it as a decline, so the parked add finishes.
  useEffect(() => () => settle(false), [settle]);

  async function add(candidate: string): Promise<void> {
    if (!canAdd || machineId === undefined) return;
    const key = normalizePath(candidate);
    if (inFlight.has(key)) return;
    inFlight.add(key);
    setBusy([...inFlight]);
    setNotice(undefined);
    setError(undefined);
    const state = store.getState();
    try {
      const outcome = await addFolder(
        {
          machineId,
          path: candidate,
          ...(entry.orgProject !== undefined
            ? { orgProject: entry.orgProject }
            : {
                localProject: {
                  ...(entry.kind === "registered" ? { projectId: entry.key } : {}),
                  path: entry.path ?? candidate,
                },
              }),
        },
        { projects: [...state.projects.values()], org: state.org, workspaceId: state.active.workspaceId },
        controller,
        (claim) => new Promise<boolean>((resolve) => {
          parked.current = resolve;
          setConfirm({ claim, path: candidate });
        }),
      );
      if (outcome.kind === "added") {
        setNotice(t("project.addFolder.added", { path: outcome.path, project: entry.name }));
        setPath("");
      } else if (outcome.kind === "already") {
        setNotice(t("project.panel.alreadyInProject", { path: candidate, project: entry.name }));
        setPath("");
      }
    } catch (err) {
      setError(t("project.addFolder.failed", { path: candidate, message: err instanceof Error ? err.message : String(err) }));
    } finally {
      inFlight.delete(key);
      setBusy([...inFlight]);
    }
  }

  function remove(folder: FootprintFolder): void {
    if (machineId === undefined || !writable) return;
    setNotice(undefined);
    setError(undefined);
    if (folder.projectId !== undefined) {
      /*
        Both records, as machine settings removes them: `project.remove` unregisters the folder on the
        machine and the checkout row is retracted after it. The daemon call is the one that matters and
        it has been sent by the time the checkout call can fail, so a failure there is reported rather
        than rolled back -- the folder really is gone from the machine.
      */
      void removeFolder(
        {
          machineId: folder.machineId,
          projectId: folder.projectId,
          path: folder.path,
          ...(entry.orgProject === undefined ? {} : { orgProject: entry.orgProject }),
        },
        controller,
      ).catch(() => setError(t("machine.folders.checkoutNotRetracted")));
      return;
    }
    // A checkout this machine has not registered: the relay row is the whole record.
    if (folder.checkoutId !== undefined) {
      void controller.deleteCheckout(folder.checkoutId).catch((err: unknown) =>
        setError(t("project.panel.removeFailed", { path: folder.path, message: err instanceof Error ? err.message : String(err) })));
    }
  }

  return (
    <section aria-labelledby="project-folders-heading" className="flex flex-col gap-3 border-t pt-4 text-sm">
      <div className="flex flex-col gap-1">
        <h4 id="project-folders-heading" className={SECTION_LABEL}>{t("project.panel.foldersLabel")}</h4>
        <p className="text-xs text-muted-foreground">{t("project.panel.foldersLead")}</p>
      </div>

      <div className="flex flex-col gap-2" data-testid="project-folders-here">
        <h5 className="text-xs font-medium">
          {machineName !== undefined || machineId !== undefined
            ? t("project.panel.thisMachine", { machine: machineName ?? nameOf(machineId!) })
            : t("project.panel.noThisMachine")}
        </h5>
        {footprint.here.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("project.panel.noFoldersHere")}</p>
        ) : (
          <ul aria-label={t("project.panel.hereListAria")} className="flex flex-col gap-1">
            {footprint.here.map((folder) => (
              <FolderRow
                key={`${folder.machineId}:${folder.path}`}
                folder={folder}
                onRemove={folder.unregistered || !writable ? undefined : () => remove(folder)}
              />
            ))}
          </ul>
        )}
        {canAdd ? (
          <div className="flex flex-col gap-1.5">
            <FolderAdder
              inputId="project-folder-path"
              machineId={machineId}
              machineName={machineName ?? (machineId === undefined ? undefined : nameOf(machineId))}
              path={path}
              onPathChange={(next) => { setPath(next); setError(undefined); }}
              onAdd={(candidate) => void add(candidate)}
              disabled={busy.length > 0}
              addLabel={t("project.panel.addFolderCta")}
            />
            {/* The local workspace's detected-folders list, with its filter and grouping: the folders
                sessions have run in, and every other project's, which adding here moves. */}
            {localContext && machineId !== undefined ? (
              <div>
                <Button type="button" variant="ghost" size="sm" onClick={() => setDetectedOpen(true)}>
                  <FolderPlus aria-hidden />
                  {t("project.panel.detectedCta")}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
        {error ? <p role="alert" className="break-all text-xs text-destructive">{error}</p> : null}
        <p role="status" className="break-all text-xs text-muted-foreground empty:hidden">{notice ?? ""}</p>
      </div>

      <div className="flex flex-col gap-2" data-testid="project-folders-elsewhere">
        <h5 className="text-xs font-medium">{t("project.panel.otherMachines")}</h5>
        {footprint.elsewhere.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("project.panel.noOtherMachines")}</p>
        ) : (
          <>
            {footprint.elsewhere.map(({ machineId: other, folders }) => (
              <div key={other} role="group" aria-label={t("project.panel.machineGroupAria", { machine: nameOf(other) })} className="flex flex-col gap-1">
                <p className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{nameOf(other)}</span>
                  {online(other) ? null : <span>{t("project.panel.machineOffline")}</span>}
                </p>
                <ul className="flex flex-col gap-1">
                  {folders.map((folder) => <FolderRow key={`${folder.machineId}:${folder.path}`} folder={folder} />)}
                </ul>
              </div>
            ))}
            <p className="text-xs text-muted-foreground">{t("project.panel.otherMachinesHint")}</p>
          </>
        )}
      </div>

      {detectedOpen && machineId !== undefined ? (
        <AddFolderToProjectDialog
          entry={entry}
          machineId={machineId}
          machineName={machineName ?? nameOf(machineId)}
          onClose={() => setDetectedOpen(false)}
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
    </section>
  );
}

function FolderRow({ folder, onRemove }: { folder: FootprintFolder; onRemove?: () => void }) {
  const t = useT();
  return (
    <li className="flex items-center gap-2 rounded-md bg-accent px-2 py-1">
      <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
      {/* `dir="rtl"` with `text-left` truncates from the front, keeping the leaf -- the card's rule. */}
      <span dir="rtl" className="min-w-0 flex-1 truncate text-left font-mono text-xs" title={folder.path}>{folder.path}</span>
      {folder.root ? <span className="shrink-0 text-xs text-muted-foreground">{t("project.panel.rootFolder")}</span> : null}
      {folder.unregistered ? <span className="shrink-0 text-xs text-muted-foreground">{t("project.panel.unregistered")}</span> : null}
      {onRemove ? (
        <button
          type="button"
          aria-label={t("project.panel.removeAria", { path: folder.path })}
          title={t("project.panel.remove")}
          className={cn("flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground", HIT_TARGET_24, FOCUS_RING)}
          onClick={onRemove}
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </button>
      ) : null}
    </li>
  );
}
