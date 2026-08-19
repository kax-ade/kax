import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { MachineInfo, OrgProjectNode } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { PathPicker } from "./PathPicker.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Label } from "./ui/label.js";
import { FOCUS_RING } from "./ui/focus.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";

/**
 * The two org-tree creation dialogs, lifted out of the retired Projects pane.
 *
 * They were the pane's only reason to exist for a relay user - a `+` above the
 * workspace card, and an "Add checkout" beside each project name - and they are
 * opened from the project switcher now, which is where "Add project…" already
 * lived. Nothing about the forms themselves changed; only who opens them.
 */

/** A relay workspace: a name, and the projects follow. */
export function NewWorkspaceDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const controller = useController();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  async function submit() {
    if (!name.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      await controller.createWorkspace(name.trim());
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-w-sm">
        <DialogHeader><DialogTitle className="text-sm">{t("project.orgDialogs.newWorkspaceTitle")}</DialogTitle></DialogHeader>
        <div className="flex flex-col gap-2">
          <Label className="text-xs">{t("project.orgDialogs.nameLabel")}</Label>
          <input
            aria-label={t("project.orgDialogs.nameAria")}
            className={`rounded bg-accent px-2 py-1 text-sm ${FOCUS_RING}`}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          {error ? <p aria-label={t("project.orgDialogs.errorAria")} className="text-[10px] text-destructive">{error}</p> : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>{t("project.orgDialogs.cancel")}</Button>
            <Button disabled={busy || !name.trim()} onClick={() => void submit()}>{t("project.orgDialogs.createCta")}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A checkout of an org project on one machine: register the directory with that
 * machine's daemon, then record it against the project.
 *
 * Both halves, in that order, because the checkout record carries the daemon
 * project id - without it the tree knows a path and nothing can be spawned there.
 */
export function AddCheckoutDialog({ project, onClose }: { project: OrgProjectNode; onClose: () => void }) {
  const t = useT();
  const controller = useController();
  const machines = useSessionState(useShallow((s) => [...s.machines.values()]));
  const workspaceMachines = machines.filter((machine) => machineForWorkspace(machine, project.workspaceId));
  const [machineId, setMachineId] = useState(workspaceMachines[0]?.machineId ?? machines[0]?.machineId ?? "");
  const [path, setPath] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  async function submit() {
    if (!machineId || !path.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      const daemonProject = await controller.addDaemonProject(machineId, path.trim());
      await controller.createCheckout(project.projectId, {
        machineId,
        path: path.trim(),
        daemonProjectId: daemonProject.projectId,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
        <DialogContent showCloseButton={false} className="max-w-md">
          <DialogHeader><DialogTitle className="text-sm">{t("project.orgDialogs.addCheckoutTitle")}</DialogTitle></DialogHeader>
          <div className="flex flex-col gap-2 text-sm">
            <Label className="text-xs">{t("project.orgDialogs.machineLabel")}</Label>
            <Select value={machineId} onValueChange={setMachineId}>
              <SelectTrigger aria-label={t("project.orgDialogs.machineAria")}><SelectValue placeholder={t("project.orgDialogs.machinePlaceholder")} /></SelectTrigger>
              <SelectContent>
                {workspaceMachines.map((machine) => (
                  <SelectItem key={machine.machineId} value={machine.machineId}>{machine.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Label className="text-xs">{t("project.orgDialogs.pathLabel")}</Label>
            <div className="flex gap-2">
              <input
                aria-label={t("project.orgDialogs.pathAria")}
                className={`min-w-0 flex-1 rounded bg-accent px-2 py-1 text-sm ${FOCUS_RING}`}
                value={path}
                onChange={(event) => setPath(event.target.value)}
                // Not a key: a path shape, not a sentence, and it reads the same in every language.
                placeholder="/absolute/path"
              />
              <Button variant="outline" disabled={!machineId} onClick={() => setPickerOpen(true)}>{t("project.orgDialogs.browseCta")}</Button>
            </div>
            {error ? <p aria-label={t("project.orgDialogs.checkoutErrorAria")} className="text-[10px] text-destructive">{error}</p> : null}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={onClose}>{t("project.orgDialogs.cancel")}</Button>
              <Button disabled={busy || !machineId || !path.trim()} onClick={() => void submit()}>{t("project.orgDialogs.addCta")}</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
      {pickerOpen ? (
        <PathPicker
          machineId={machineId}
          select="directory"
          initialPath={path || undefined}
          onSelect={(nextPath) => {
            setPath(nextPath);
            setPickerOpen(false);
          }}
          onCancel={() => setPickerOpen(false)}
        />
      ) : null}
    </>
  );
}

/**
 * A machine is offered for a workspace unless it declares itself scoped to
 * another one. The field is optional on the wire, so absence means "any".
 */
function machineForWorkspace(machine: MachineInfo, workspaceId: string): boolean {
  const scoped = machine as MachineInfo & { workspaceId?: string };
  return !scoped.workspaceId || scoped.workspaceId === workspaceId;
}
