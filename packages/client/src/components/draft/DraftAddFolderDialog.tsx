import { useEffect, useId, useRef, useState } from "react";
import { useT } from "../../i18n/index.js";
import { useController, useStoreApi } from "../../react/context.js";
import { draftLocationKey } from "../../store/draftLocations.js";
import { addFolder } from "../addFolder.js";
import { claimProjectName, type FolderClaim } from "../folderClaims.js";
import { MoveFolderConfirm } from "../MoveFolderConfirm.js";
import { canWrite } from "../project/addProjectTarget.js";
import { FolderAdder } from "../project/FolderAdder.js";
import type { ProjectEntry } from "../session-list.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog.js";

export function DraftAddFolderDialog({ entry, machineId, machineName, scopeKey, onClose, onAdded }: {
  entry: ProjectEntry;
  machineId: string;
  machineName: string;
  scopeKey: string;
  onClose: () => void;
  onAdded: (path: string) => void;
}) {
  const t = useT();
  const controller = useController();
  const store = useStoreApi();
  const inputId = useId();
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [confirm, setConfirm] = useState<{ claim: FolderClaim; path: string }>();
  const decide = useRef<(accepted: boolean) => void>(undefined);
  const alive = useRef(false);
  const inFlight = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      decide.current?.(false);
      decide.current = undefined;
    };
  }, []);

  function settle(accepted: boolean) {
    decide.current?.(accepted);
    decide.current = undefined;
    setConfirm(undefined);
  }

  async function add(candidate: string) {
    if (inFlight.current) return;
    const state = store.getState();
    if (draftLocationKey(state.active, machineId) !== scopeKey) return;
    if (entry.orgProject !== undefined) {
      const workspace = state.org?.workspaces.find((w) => w.workspaceId === entry.orgProject?.workspaceId);
      if (!canWrite(workspace?.role) || !workspace?.projects.some((p) => p.projectId === entry.orgProject?.projectId)) {
        setError(t("project.panel.noLongerWritable", { workspace: workspace?.name ?? entry.name }));
        return;
      }
    }
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await addFolder(
        {
          machineId,
          path: candidate,
          ...(entry.orgProject === undefined
            ? { localProject: { projectId: entry.key, path: entry.path ?? candidate } }
            : { orgProject: entry.orgProject }),
        },
        { projects: [...state.projects.values()], org: state.org, workspaceId: state.active.workspaceId },
        controller,
        (claim) => new Promise<boolean>((resolve) => {
          if (!alive.current) { resolve(false); return; }
          decide.current = resolve;
          setConfirm({ claim, path: candidate });
        }),
      );
      if (!alive.current || draftLocationKey(store.getState().active, machineId) !== scopeKey) return;
      if (result.kind === "added") onAdded(result.path);
      else if (result.kind === "already") onAdded(candidate);
    } catch (err) {
      if (alive.current) setError(t("project.addFolder.failed", { path: candidate, message: err instanceof Error ? err.message : String(err) }));
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  }

  return (
    <>
      <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
        <DialogContent showCloseButton={false}>
          <DialogTitle>{t("project.addFolder.title", { project: entry.name })}</DialogTitle>
          <DialogDescription>{machineName}</DialogDescription>
          <FolderAdder machineId={machineId} machineName={machineName} path={path} onPathChange={setPath}
            onAdd={(candidate) => void add(candidate)} disabled={busy} inputId={inputId} addLabel={t("project.panel.addFolderCta")} />
          {error === undefined ? null : <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
          <Button className="justify-self-end" variant="ghost" disabled={busy} onClick={onClose}>{t("project.panel.cancel")}</Button>
        </DialogContent>
      </Dialog>
      {confirm === undefined ? null : (
        <MoveFolderConfirm path={confirm.path} holder={claimProjectName(confirm.claim) ?? ""}
          onCancel={() => settle(false)} onConfirm={() => settle(true)} />
      )}
    </>
  );
}
