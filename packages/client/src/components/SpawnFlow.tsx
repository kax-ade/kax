import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import type { ProjectInfo, SpawnTargetMsg, Vendor } from "@cadre/protocol";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { Label } from "./ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";

type PermissionMode = "prompt" | "allow";

export function SpawnFlow({ project, onClose }: { project: ProjectInfo; onClose: () => void }) {
  const controller = useController();
  const worktrees = useSessionState(useShallow((s) => s.worktrees.get(project.projectId) ?? []));
  const hasIsolation = project.vcs.capabilities.isolation !== "none";
  const [vendor, setVendor] = useState<Vendor>("claude");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("prompt");
  const [runIn, setRunIn] = useState("worktree.new");

  function buildTarget(): SpawnTargetMsg {
    if (!hasIsolation) return { kind: "project", projectId: project.projectId };
    if (runIn === "worktree.new") {
      return project.defaultRef
        ? { kind: "worktree.new", projectId: project.projectId, base: project.defaultRef }
        : { kind: "worktree.new", projectId: project.projectId };
    }
    const [, worktreeId = ""] = runIn.split(":");
    return { kind: "worktree.existing", worktreeId };
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-w-sm">
        <DialogHeader><DialogTitle className="text-sm">Spawn in {project.name}</DialogTitle></DialogHeader>
        <div className="flex flex-col gap-2 text-sm">
          <Label className="text-xs">Vendor</Label>
          <Select value={vendor} onValueChange={(v) => setVendor(v as Vendor)}>
            <SelectTrigger aria-label="vendor"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="claude">claude</SelectItem>
              <SelectItem value="codex">codex</SelectItem>
            </SelectContent>
          </Select>
          <Label className="text-xs">Permissions</Label>
          <Select value={permissionMode} onValueChange={(v) => setPermissionMode(v as PermissionMode)}>
            <SelectTrigger aria-label="permissions"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="prompt">prompt</SelectItem>
              <SelectItem value="allow">allow</SelectItem>
            </SelectContent>
          </Select>
          {hasIsolation ? (
            <>
              <Label className="text-xs">Run in</Label>
              <Select value={runIn} onValueChange={setRunIn}>
                <SelectTrigger aria-label="run in"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="worktree.new">new {project.vcs.refKind} from {project.defaultRef ?? "default"}</SelectItem>
                  {worktrees.map((w) => (
                    <SelectItem key={w.worktreeId} value={`worktree.existing:${w.worktreeId}`}>
                      {w.ref}{w.isPrimary ? " (primary)" : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          ) : null}
          <Button onClick={() => { controller.spawnTo(buildTarget(), vendor, {}); onClose(); }}>Spawn</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
