import { useState, type ReactNode } from "react";
import { Settings, MoreHorizontal } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import { MachineBadge } from "./MachineBadge.js";
import { PresenceAvatars } from "./PresenceAvatars.js";
import { ShareDialog } from "./ShareDialog.js";
import { SpawnFlow } from "./SpawnFlow.js";
import { Button } from "./ui/button.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";
import type { Controller } from "../store/controller.js";
import type { ProjectInfo, SessionSummary, WorktreeInfo, WorktreeStatus } from "@cadre/protocol";

const STATUS: Record<string, string> = { running: "text-ok", ended: "text-muted-foreground", error: "text-destructive" };

export function WorkspaceSidebar({
  onOpenSession,
  onOpenSettings,
  children,
}: {
  onOpenSession: (sessionId: string) => void;
  onOpenSettings?: () => void;
  children?: ReactNode;
}) {
  const controller = useController();
  const projects = useSessionState(useShallow((s) => [...s.projects.values()]));
  const worktrees = useSessionState(useShallow((s) => s.worktrees));
  const worktreeStatuses = useSessionState(useShallow((s) => s.worktreeStatuses));
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const active = useSessionState((s) => s.activeSessionId);
  const workspaces = useSessionState(useShallow((s) => s.workspaces));
  const activeWorkspaceId = useSessionState((s) => s.activeWorkspaceId);
  const setActiveWorkspace = useSessionState((s) => s.setActiveWorkspace);
  const createWorkspace = useSessionState((s) => s.createWorkspace);

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);
  const visibleProjects = activeWorkspace
    ? projects.filter((p) => activeWorkspace.projectRefs.some((r) => r.projectId === p.projectId && r.machineId === p.machineId))
    : projects;

  const sessionsByWorktree = new Map<string, SessionSummary[]>();
  const sessionsByProject = new Map<string, SessionSummary[]>();
  for (const session of sessions) {
    if (session.worktreeId) {
      const list = sessionsByWorktree.get(session.worktreeId) ?? [];
      list.push(session);
      sessionsByWorktree.set(session.worktreeId, list);
    } else if (session.projectId) {
      const list = sessionsByProject.get(session.projectId) ?? [];
      list.push(session);
      sessionsByProject.set(session.projectId, list);
    }
  }

  return (
    <div className="flex w-72 shrink-0 flex-col border-r border-border bg-card text-sm">
      <div className="scrollbar-monaco flex-1 overflow-y-auto p-2">
        <div className="flex items-center gap-2 px-1 pb-2">
          <Select value={activeWorkspaceId ?? "__all__"} onValueChange={(v) => setActiveWorkspace(v === "__all__" ? undefined : v)}>
            <SelectTrigger aria-label="active workspace" className="h-7 flex-1 text-xs"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">All projects</SelectItem>
              {workspaces.map((w) => <SelectItem key={w.id} value={w.id}>{w.name}</SelectItem>)}
            </SelectContent>
          </Select>
          <Button
            variant="outline"
            size="icon"
            aria-label="new workspace"
            className="h-7 w-7"
            onClick={() => createWorkspace(`Workspace ${workspaces.length + 1}`)}
          >
            +
          </Button>
        </div>
        <AddProjectRow />
        {visibleProjects.map((project) => (
          <ProjectBlock
            key={`${project.machineId}:${project.projectId}`}
            project={project}
            worktrees={worktrees.get(project.projectId) ?? []}
            worktreeStatuses={worktreeStatuses}
            sessionsByWorktree={sessionsByWorktree}
            sessionsByProject={sessionsByProject}
            active={active}
            onOpenSession={onOpenSession}
            controller={controller}
          />
        ))}
        {children}
      </div>
      <Button
        type="button"
        variant="ghost"
        aria-label="open settings"
        className="justify-start gap-2 rounded-none border-t border-border"
        onClick={() => onOpenSettings?.()}
      >
        <Settings className="h-3.5 w-3.5" aria-hidden /> Settings
      </Button>
    </div>
  );
}

function AddProjectRow() {
  const controller = useController();
  const machines = useSessionState(useShallow((s) => [...s.machines.values()]));
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState("");
  const [machineId, setMachineId] = useState("local");

  if (!open) {
    return (
      <Button
        variant="outline"
        size="sm"
        className="mb-2 w-full justify-start border-dashed text-muted-foreground"
        onClick={() => setOpen(true)}
      >
        Add project...
      </Button>
    );
  }

  return (
    <div className="mb-2 rounded border border-border p-2">
      <Select value={machineId} onValueChange={setMachineId}>
        <SelectTrigger aria-label="project machine" className="mb-1 w-full text-xs"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="local">this machine</SelectItem>
          {machines.map((machine) => (
            <SelectItem key={machine.machineId} value={machine.machineId}>
              {machine.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <input
        aria-label="project path"
        className="w-full bg-background text-xs outline-none"
        placeholder="/absolute/path"
        value={path}
        onChange={(e) => setPath(e.target.value)}
      />
      <div className="mt-1 flex justify-end gap-1">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            setOpen(false);
            setPath("");
            setMachineId("local");
          }}
        >
          Cancel
        </Button>
        <Button
          size="sm"
          onClick={() => {
            controller.addProject(machineId, path);
            setOpen(false);
            setPath("");
            setMachineId("local");
          }}
        >
          Add
        </Button>
      </div>
    </div>
  );
}

function ProjectBlock({
  project,
  worktrees,
  worktreeStatuses,
  sessionsByWorktree,
  sessionsByProject,
  active,
  onOpenSession,
  controller,
}: {
  project: ProjectInfo;
  worktrees: WorktreeInfo[];
  worktreeStatuses: Map<string, WorktreeStatus>;
  sessionsByWorktree: Map<string, SessionSummary[]>;
  sessionsByProject: Map<string, SessionSummary[]>;
  active?: string;
  onOpenSession: (sessionId: string) => void;
  controller: Controller;
}) {
  const hasIsolation = project.vcs.capabilities.isolation !== "none";
  const sortedWorktrees = [...worktrees].sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  const projectKind = hasIsolation ? `${project.vcs.kind} - ${project.vcs.refKind}` : "folder";
  const machine = useSessionState((s) => s.machines.get(project.machineId));
  const machineKnown = useSessionState((s) => s.machines.has(project.machineId));
  const relayUser = useSessionState((s) => s.relayUser);
  const canShare = !!relayUser && project.machineId !== "local" && machineKnown;
  const machineOffline = !!machine && !machine.online;
  const [flowOpen, setFlowOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);

  return (
    <div className={cn("mb-2", machineOffline && "opacity-60")}>
      <div className="flex items-center justify-between gap-2 px-1 py-1">
        <span className="truncate text-xs font-medium">{project.name}</span>
        <div className="flex shrink-0 items-center gap-2">
          <MachineBadge machineId={project.machineId} />
          <span className="text-[10px] text-muted-foreground">{projectKind}</span>
          {canShare ? (
            <button
              aria-label={`share ${project.name}`}
              className="rounded border border-border px-1 text-[10px] hover:bg-accent"
              onClick={() => setShareOpen(true)}
            >
              Share
            </button>
          ) : null}
          <button
            aria-label={`spawn in ${project.name}`}
            className="rounded border border-border px-1 text-[10px] hover:bg-accent"
            onClick={() => setFlowOpen(true)}
          >
            +
          </button>
        </div>
      </div>
      {shareOpen ? <ShareDialog machineId={project.machineId} onClose={() => setShareOpen(false)} /> : null}
      {flowOpen ? <SpawnFlow project={project} onClose={() => setFlowOpen(false)} /> : null}
      {project.health !== "ok" ? (
        <button
          className="mb-1 ml-2 rounded bg-destructive/10 px-2 py-0.5 text-[10px] text-destructive hover:opacity-90"
          onClick={() => controller.reconnectProject(project.projectId)}
        >
          {project.health === "unauthenticated" ? "Sign in" : "Reconnect"}
        </button>
      ) : null}
      {hasIsolation ? (
        <ul role="tree">
          {sortedWorktrees.map((worktree) => {
            const status = worktreeStatuses.get(worktree.worktreeId) ?? worktree.status;
            const sessions = sessionsByWorktree.get(worktree.worktreeId) ?? [];
            return (
              <li key={worktree.worktreeId} role="treeitem" aria-label={worktree.ref} className="ml-2">
                <div className="group flex items-center gap-2 px-1 py-0.5">
                  <StatusDot status={status} />
                  <span className="min-w-0 flex-1 truncate text-xs">{worktree.ref}</span>
                  {project.vcs.capabilities.fileStatus && status.state === "dirty" && status.changedFiles > 0 ? (
                    <span className="rounded bg-muted px-1 text-[10px]">{status.changedFiles}</span>
                  ) : null}
                  {(project.vcs.capabilities.merge || !worktree.isPrimary) ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon" aria-label={`worktree actions ${worktree.ref}`} className="ml-auto h-5 w-5 opacity-0 group-hover:opacity-100">
                          <MoreHorizontal className="h-4 w-4" aria-hidden />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {project.vcs.capabilities.merge ? (
                          <DropdownMenuItem aria-label={`merge ${worktree.ref}`} onSelect={() => controller.mergeWorktree(worktree.worktreeId)}>Merge</DropdownMenuItem>
                        ) : null}
                        {!worktree.isPrimary ? (
                          <DropdownMenuItem aria-label={`discard ${worktree.ref}`} onSelect={() => controller.removeWorktree(worktree.worktreeId)}>Discard</DropdownMenuItem>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </div>
                <ul className="ml-3">
                  {sessions.map((session) => (
                    <SessionRow key={session.sessionId} session={session} active={active} onOpenSession={onOpenSession} />
                  ))}
                </ul>
              </li>
            );
          })}
        </ul>
      ) : (
        <ul className="ml-2">
          {(sessionsByProject.get(project.projectId) ?? []).map((session) => (
            <SessionRow key={session.sessionId} session={session} active={active} onOpenSession={onOpenSession} />
          ))}
        </ul>
      )}
    </div>
  );
}

function StatusDot({ status }: { status: WorktreeStatus }) {
  return (
    <span
      className={cn(
        "text-[10px]",
        status.state === "dirty" && "text-amber-600",
        status.state === "conflict" && "text-destructive",
        status.state === "clean" && "text-muted-foreground",
      )}
    >
      *
    </span>
  );
}

function SessionRow({
  session,
  active,
  onOpenSession,
}: {
  session: SessionSummary;
  active?: string;
  onOpenSession: (sessionId: string) => void;
}) {
  return (
    <li className={cn("flex items-center gap-2 rounded px-2 py-1", session.sessionId === active && "bg-accent")}>
      <span className={cn("text-[8px]", STATUS[session.status] ?? "text-muted-foreground")}>*</span>
      <button className="min-w-0 flex-1 truncate text-left" onClick={() => onOpenSession(session.sessionId)}>
        {session.name || session.cwd}
      </button>
      <PresenceAvatars sessionId={session.sessionId} />
      <span className="shrink-0 text-[10px] text-muted-foreground">{session.vendor}</span>
    </li>
  );
}
