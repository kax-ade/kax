import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import type { ProjectInfo, SpawnTargetMsg, Vendor } from "@cadre/protocol";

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
    <div className="rounded border border-border bg-background p-3 text-sm shadow-lg">
      <div className="mb-2 flex items-center gap-2">
        <span className="text-xs font-medium">Spawn in {project.name}</span>
        <button aria-label="close flow" className="ml-auto text-xs text-muted-foreground" onClick={onClose}>
          x
        </button>
      </div>
      <label className="mb-1 block text-xs" htmlFor={`spawn-vendor-${project.projectId}`}>Vendor</label>
      <select
        id={`spawn-vendor-${project.projectId}`}
        aria-label="vendor"
        className="mb-2 w-full rounded border border-border bg-background px-1 text-xs"
        value={vendor}
        onChange={(e) => setVendor(e.target.value as Vendor)}
      >
        <option value="claude">claude</option>
        <option value="codex">codex</option>
      </select>
      <label className="mb-1 block text-xs" htmlFor={`spawn-permissions-${project.projectId}`}>Permissions</label>
      <select
        id={`spawn-permissions-${project.projectId}`}
        aria-label="permissions"
        className="mb-2 w-full rounded border border-border bg-background px-1 text-xs"
        value={permissionMode}
        onChange={(e) => setPermissionMode(e.target.value as PermissionMode)}
      >
        <option value="prompt">prompt</option>
        <option value="allow">allow</option>
      </select>
      {hasIsolation ? (
        <>
          <label className="mb-1 block text-xs" htmlFor={`spawn-run-in-${project.projectId}`}>Run in</label>
          <select
            id={`spawn-run-in-${project.projectId}`}
            aria-label="run in"
            className="mb-2 w-full rounded border border-border bg-background px-1 text-xs"
            value={runIn}
            onChange={(e) => setRunIn(e.target.value)}
          >
            <option value="worktree.new">new {project.vcs.refKind} from {project.defaultRef ?? "default"}</option>
            {worktrees.map((worktree) => (
              <option key={worktree.worktreeId} value={`worktree.existing:${worktree.worktreeId}`}>
                {worktree.ref}{worktree.isPrimary ? " (primary)" : ""}
              </option>
            ))}
          </select>
        </>
      ) : null}
      <button
        className="w-full rounded bg-primary px-2 py-1 text-xs text-primary-foreground"
        onClick={() => {
          controller.spawnTo(buildTarget(), vendor, {});
          onClose();
        }}
      >
        Spawn
      </button>
    </div>
  );
}
