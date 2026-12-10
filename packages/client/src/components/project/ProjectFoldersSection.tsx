import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceRole } from "@cadre/protocol";
import { FolderMinus, FolderPlus, Folder, X } from "lucide-react";
import { useController, useSessionState, useStoreApi } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { addFolder } from "../addFolder.js";
import { removeFolder, unfileFolder, UnfileReAddError } from "../removeFolder.js";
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
import { FilePathTooltip, Tooltip } from "../ui/tooltip.js";

/**
 * **A project's folders, on this machine and on every other** -- the edit panel's answer to "where is
 * this project".
 *
 * Two halves, and only the first is editable:
 *
 * - **This machine** -- the folders the panel can act on: add one (typed, browsed, or, in the local
 *   workspace, picked from the folders sessions have run in), take one out of the project, or remove
 *   one from the machine. Every add goes through {@link addFolder} and every remove through
 *   {@link removeFolder}, the same two functions machine settings and "Add folder…" use, so the
 *   one-folder-one-project rule and the two-record removal (daemon project and org checkout) apply
 *   here exactly as they do there. Taking a folder out keeps it on the machine ({@link unfileFolder}).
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
  projectRole,
  projectAccessKnown,
}: {
  entry: ProjectEntry;
  /** The machine this panel calls "this machine". `undefined` when there is none to act on. */
  machineId: string | undefined;
  machineName: string | undefined;
  projectRole?: WorkspaceRole | undefined;
  projectAccessKnown: boolean;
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
  const writable = machineId !== undefined && machineWritable
    && (entry.orgProject === undefined || (projectAccessKnown && canWrite(projectRole ?? workspace.role)));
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
    }
    // A checkout this machine has not registered is not offered this: the relay row is its whole
    // record, so taking it out of the project (`unfile`) is all there is to do with it.
  }

  /*
    **Out of the project, kept on the machine** -- see `unfileFolder`. Offered wherever it means
    something different from the remove beside it:

     - a workspace folder with a checkout to retract (a checkout-only row has nothing on the machine,
       so its one control is this, and the remove is not drawn for it);
     - a local folder in a project of more than one: the only folder of a local project *is* that
       project, so taking it out of the project would leave it exactly where it is.
  */
  const unfilable = (folder: FootprintFolder): boolean => {
    if (folder.unregistered || !writable) return false;
    if (entry.orgProject !== undefined) return folder.checkoutId !== undefined || folder.projectId !== undefined;
    return localContext && folder.projectId !== undefined && footprint.here.length > 1;
  };

  async function unfile(folder: FootprintFolder): Promise<void> {
    if (machineId === undefined || !unfilable(folder)) return;
    // The local arm is two awaited daemon writes, so a second click while the first is out would
    // remove a folder the first is about to register again.
    const key = normalizePath(folder.path);
    if (inFlight.has(key)) return;
    inFlight.add(key);
    setBusy([...inFlight]);
    setNotice(undefined);
    setError(undefined);
    try {
      const outcome = await unfileFolder(
        {
          machineId: folder.machineId,
          projectId: folder.projectId ?? "",
          path: folder.path,
          ...(folder.checkoutId === undefined ? {} : { checkoutId: folder.checkoutId }),
          ...(entry.orgProject === undefined ? {} : { orgProject: entry.orgProject }),
        },
        controller,
      );
      if (outcome.kind === "own-project") setNotice(t("project.panel.unfiledLocal", { path: folder.path }));
      // A checkout-only row had nothing on the machine, so "still registered" would be untrue of it.
      else if (outcome.kind === "checkout") {
        setNotice(t(folder.projectId === undefined ? "project.panel.unfiledOrgOnly" : "project.panel.unfiledOrg", { path: folder.path, project: entry.name }));
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(err instanceof UnfileReAddError
        ? t("project.panel.unfileReAddFailed", { path: folder.path, message })
        : t("project.panel.unfileFailed", { path: folder.path, message }));
    } finally {
      inFlight.delete(key);
      setBusy([...inFlight]);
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
                // A checkout-only row has nothing on the machine to remove, so the unfile is its one control.
                onRemove={folder.unregistered || !writable || folder.projectId === undefined ? undefined : () => remove(folder)}
                onUnfile={unfilable(folder) ? () => void unfile(folder) : undefined}
                busy={busy.includes(normalizePath(folder.path))}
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

function FolderRow({
  folder,
  onRemove,
  onUnfile,
  busy = false,
}: {
  folder: FootprintFolder;
  onRemove?: () => void;
  onUnfile?: () => void;
  busy?: boolean;
}) {
  const t = useT();
  return (
    <li className="flex items-center gap-2 rounded-md bg-accent px-2 py-1">
      <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
      {/* `dir="rtl"` with `text-left` truncates from the front, keeping the leaf -- the card's rule. */}
      <FilePathTooltip label={folder.path} anchorClassName="min-w-0 flex-1">
        <span dir="rtl" className="min-w-0 flex-1 truncate text-left font-mono text-xs">{folder.path}</span>
      </FilePathTooltip>
      {folder.root ? <span className="shrink-0 text-xs text-muted-foreground">{t("project.panel.rootFolder")}</span> : null}
      {folder.unregistered ? <span className="shrink-0 text-xs text-muted-foreground">{t("project.panel.unregistered")}</span> : null}
      {onUnfile ? (
        <Tooltip label={t("project.panel.unfile")}><button
          type="button"
          aria-label={t("project.panel.unfileAria", { path: folder.path })}
          disabled={busy}
          className={cn("flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground disabled:opacity-50", HIT_TARGET_24, FOCUS_RING)}
          onClick={onUnfile}
        >
          <FolderMinus className="h-3.5 w-3.5" aria-hidden />
        </button></Tooltip>
      ) : null}
      {onRemove ? (
        <Tooltip label={t("project.panel.remove")}><button
          type="button"
          aria-label={t("project.panel.removeAria", { path: folder.path })}
          disabled={busy}
          className={cn("flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground", HIT_TARGET_24, FOCUS_RING)}
          onClick={onRemove}
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </button></Tooltip>
      ) : null}
    </li>
  );
}
