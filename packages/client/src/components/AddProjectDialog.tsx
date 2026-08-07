import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Label } from "./ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";
import type { OrgWorkspaceNode, WorkspaceRole } from "@cadre/protocol";

/**
 * What "add a project" means here, which depends entirely on the context.
 *
 * - `local` - no org tree: a project is a directory on a machine, registered with that machine's
 *   daemon (`controller.addProject`).
 * - `org` - a relay org tree: a project is a record in the *active* workspace
 *   (`controller.createOrgProject`), and checkouts are attached to it afterwards.
 * - `none` - an org tree that names no workspace this user may write to. There is nothing to add a
 *   project to, so the affordance is absent rather than disabled-and-lying.
 */
export type AddProjectTarget =
  | { kind: "local" }
  | { kind: "org"; workspace: OrgWorkspaceNode }
  | { kind: "none" };

function canWrite(role: WorkspaceRole): boolean {
  return role === "owner" || role === "admin" || role === "member";
}

/**
 * Which of the two flows this context wants.
 *
 * The active workspace resolves the way the projects tree resolves it - the pinned one, else the
 * tree's first - so the switcher and the tree can never disagree about which workspace a new
 * project lands in.
 */
export function useAddProjectTarget(): AddProjectTarget {
  const org = useSessionState((s) => s.org);
  const workspaceId = useSessionState((s) => s.active.workspaceId);
  if (!org) return { kind: "local" };
  const workspace = org.workspaces.find((w) => w.workspaceId === workspaceId) ?? org.workspaces[0];
  if (!workspace || !canWrite(workspace.role)) return { kind: "none" };
  return { kind: "org", workspace };
}

/** The dialog `target` calls for. `none` renders nothing; callers should not offer the action. */
export function AddProjectDialog({ target, onClose }: { target: AddProjectTarget; onClose: () => void }) {
  if (target.kind === "org") return <NewOrgProjectDialog workspace={target.workspace} onClose={onClose} />;
  if (target.kind === "local") return <NewLocalProjectDialog onClose={onClose} />;
  return null;
}

/**
 * A project in a relay workspace: a name, and nothing else. Checkouts - which machine, which path -
 * are attached afterwards, because one org project spans several machines.
 */
export function NewOrgProjectDialog({ workspace, onClose }: { workspace: OrgWorkspaceNode; onClose: () => void }) {
  const controller = useController();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  async function submit() {
    if (!name.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      await controller.createOrgProject(workspace.workspaceId, name.trim());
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
        <DialogHeader><DialogTitle className="text-sm">New project</DialogTitle></DialogHeader>
        <div className="flex flex-col gap-2">
          <Label className="text-xs" htmlFor="new-org-project-name">Name</Label>
          <input
            id="new-org-project-name"
            aria-label="project name"
            className="rounded border border-border bg-background px-2 py-1 text-sm outline-none"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          {error ? <p className="text-[10px] text-destructive">{error}</p> : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button disabled={busy || !name.trim()} onClick={() => void submit()}>Create</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A project on one machine: pick the machine, name the directory.
 *
 * This is the old sidebar `AddProjectRow`, unchanged in behaviour and moved into a dialog because
 * its new entry point is a dropdown item, which cannot expand into a form in place.
 */
export function NewLocalProjectDialog({ onClose }: { onClose: () => void }) {
  const controller = useController();
  const machines = useSessionState(useShallow((s) => [...s.machines.values()]));
  const [path, setPath] = useState("");
  // §4.2.2: derived from the store rather than hard-coded "local". Resolves to the synthesized
  // local machine in a local context and to the first relay machine in a relay context, where a
  // hard-coded "local" produced a project.add addressed to a machine the pool has no client for.
  const [selectedMachineId, setSelectedMachineId] = useState("");
  const defaultMachineId = machines[0]?.machineId ?? "";
  const machineId = machines.some((machine) => machine.machineId === selectedMachineId)
    ? selectedMachineId
    : defaultMachineId;

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-w-sm">
        <DialogHeader><DialogTitle className="text-sm">Add project</DialogTitle></DialogHeader>
        <div className="flex flex-col gap-2">
          <Label className="text-xs" htmlFor="new-project-machine">Machine</Label>
          <Select value={machineId} onValueChange={setSelectedMachineId}>
            <SelectTrigger id="new-project-machine" aria-label="project machine" className="w-full text-xs">
              <SelectValue placeholder="No machine available" />
            </SelectTrigger>
            <SelectContent>
              {machines.map((machine) => (
                <SelectItem key={machine.machineId} value={machine.machineId}>
                  {machine.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Label className="text-xs" htmlFor="new-project-path">Path</Label>
          <input
            id="new-project-path"
            aria-label="project path"
            className="rounded border border-border bg-background px-2 py-1 text-sm outline-none"
            placeholder="/absolute/path"
            value={path}
            onChange={(event) => setPath(event.target.value)}
          />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button
              disabled={machineId === ""}
              onClick={() => {
                controller.addProject(machineId, path);
                onClose();
              }}
            >
              Add
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
