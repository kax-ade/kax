import { useMemo, useState, type ReactNode } from "react";
import { MoreHorizontal, Plus } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import { MachineBadge } from "./MachineBadge.js";
import { PresenceAvatars } from "./PresenceAvatars.js";
import { sessionTitle } from "./session-list.js";
import { ShareDialog } from "./ShareDialog.js";
import { SpawnFlow } from "./SpawnFlow.js";
import { PathPicker } from "./PathPicker.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu.js";
import { Label } from "./ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";
import type { Controller } from "../store/controller.js";
import { selectActiveRelayAccount } from "../store/context.js";
import type {
  MachineInfo,
  OrgCheckoutInfo,
  OrgProjectNode,
  OrgTree,
  OrgWorkspaceNode,
  ProjectInfo,
  SessionSummary,
  WorkspaceRole,
  WorktreeInfo,
  WorktreeStatus,
} from "@cadre/protocol";

const STATUS: Record<string, string> = { running: "text-ok", ended: "text-muted-foreground", error: "text-destructive" };

/**
 * The project / worktree / session tree, unchanged, as one stacked sidebar section.
 *
 * Lifted out of `WorkspaceSidebar` when the sidebar became a stack of sections: the shell owns the
 * project switcher, the section list and the settings footer, and each section owns its own scroll
 * area. Nothing about the tree itself moved.
 */
export function ExplorerSection({
  onOpenSession,
}: {
  onOpenSession: (sessionId: string) => void;
}) {
  const org = useSessionState((s) => s.org);

  return (
    <section aria-label="explorer" className="flex min-h-0 flex-auto flex-col">
      <h2 className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-muted-foreground">Explorer</h2>
      <div className="scrollbar-monaco min-h-0 flex-1 overflow-y-auto p-2">
        {org
          ? <OrgWorkspaceContents org={org} onOpenSession={onOpenSession} />
          : <LegacyWorkspaceContents onOpenSession={onOpenSession} />}
      </div>
    </section>
  );
}

function LegacyWorkspaceContents({ onOpenSession }: { onOpenSession: (sessionId: string) => void }) {
  const controller = useController();
  const projects = useSessionState(useShallow((s) => [...s.projects.values()]));
  const worktrees = useSessionState(useShallow((s) => s.worktrees));
  const worktreeStatuses = useSessionState(useShallow((s) => s.worktreeStatuses));
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const active = useSessionState((s) => s.activeSessionId);

  // W2: replaced by workspace rail
  const { sessionsByProject, sessionsByWorktree } = groupSessions(sessions);

  return (
    <>
      <AddProjectRow />
      {projects.map((project) => (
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
    </>
  );
}

function OrgWorkspaceContents({
  org,
  onOpenSession,
}: {
  org: OrgTree;
  onOpenSession: (sessionId: string) => void;
}) {
  const controller = useController();
  const projects = useSessionState(useShallow((s) => s.projects));
  const worktrees = useSessionState(useShallow((s) => s.worktrees));
  const worktreeStatuses = useSessionState(useShallow((s) => s.worktreeStatuses));
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const active = useSessionState((s) => s.activeSessionId);
  const activeScope = useSessionState((s) => s.active);
  const [workspaceDialog, setWorkspaceDialog] = useState(false);
  const [projectDialogWorkspace, setProjectDialogWorkspace] = useState<OrgWorkspaceNode | undefined>();
  const [checkoutProject, setCheckoutProject] = useState<OrgProjectNode | undefined>();

  const activeWorkspace = org.workspaces.find((w) => w.workspaceId === activeScope.workspaceId) ?? org.workspaces[0];
  const checkoutKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const workspace of org.workspaces) {
      for (const project of workspace.projects) {
        for (const checkout of project.checkouts) {
          if (checkout.daemonProjectId) keys.add(`${checkout.machineId}:${checkout.daemonProjectId}`);
        }
      }
    }
    return keys;
  }, [org]);
  const ungrouped = sessions.filter((session) => !session.projectId || !checkoutKeys.has(`${session.machineId}:${session.projectId}`));
  const { sessionsByProject, sessionsByWorktree } = groupSessions(sessions);

  return (
    <>
      <div className="flex justify-end px-1 pb-2">
        <Button
          variant="outline"
          size="icon"
          aria-label="new workspace"
          className="h-7 w-7"
          onClick={() => setWorkspaceDialog(true)}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden />
        </Button>
      </div>

      {activeWorkspace ? (
        <div className="mb-3 rounded border border-border/70 p-2">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-xs font-medium">{activeWorkspace.name}</p>
              <RoleBadge role={activeWorkspace.role} />
            </div>
            {canWrite(activeWorkspace.role) ? (
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1 text-xs"
                onClick={() => setProjectDialogWorkspace(activeWorkspace)}
              >
                <Plus className="h-3 w-3" aria-hidden /> Project
              </Button>
            ) : null}
          </div>
          {activeWorkspace.projects.length === 0 ? (
            <p className="px-1 py-3 text-xs text-muted-foreground">No projects</p>
          ) : null}
          {activeWorkspace.projects.map((project) => (
            <OrgProjectBlock
              key={project.projectId}
              workspace={activeWorkspace}
              project={project}
              daemonProjects={projects}
              worktrees={worktrees}
              worktreeStatuses={worktreeStatuses}
              sessionsByProject={sessionsByProject}
              sessionsByWorktree={sessionsByWorktree}
              active={active}
              onOpenSession={onOpenSession}
              controller={controller}
              onAddCheckout={() => setCheckoutProject(project)}
            />
          ))}
        </div>
      ) : (
        <div className="mb-3 rounded border border-dashed border-border p-3 text-xs text-muted-foreground">
          Create a workspace to start grouping projects.
        </div>
      )}

      {ungrouped.length > 0 ? (
        <div className="mb-2">
          <p className="px-1 pb-1 text-[10px] uppercase text-muted-foreground">Ungrouped</p>
          <ul>
            {ungrouped.map((session) => (
              <SessionRow key={session.sessionId} session={session} active={active} onOpenSession={onOpenSession} />
            ))}
          </ul>
        </div>
      ) : null}

      {workspaceDialog ? <NewWorkspaceDialog onClose={() => setWorkspaceDialog(false)} /> : null}
      {projectDialogWorkspace ? (
        <NewOrgProjectDialog workspace={projectDialogWorkspace} onClose={() => setProjectDialogWorkspace(undefined)} />
      ) : null}
      {checkoutProject ? <AddCheckoutDialog project={checkoutProject} onClose={() => setCheckoutProject(undefined)} /> : null}
    </>
  );
}

function OrgProjectBlock({
  workspace,
  project,
  daemonProjects,
  worktrees,
  worktreeStatuses,
  sessionsByWorktree,
  sessionsByProject,
  active,
  onOpenSession,
  controller,
  onAddCheckout,
}: {
  workspace: OrgWorkspaceNode;
  project: OrgProjectNode;
  daemonProjects: Map<string, ProjectInfo>;
  worktrees: Map<string, WorktreeInfo[]>;
  worktreeStatuses: Map<string, WorktreeStatus>;
  sessionsByWorktree: Map<string, SessionSummary[]>;
  sessionsByProject: Map<string, SessionSummary[]>;
  active?: string;
  onOpenSession: (sessionId: string) => void;
  controller: Controller;
  onAddCheckout: () => void;
}) {
  return (
    <div className="mb-2 border-t border-border/60 pt-2">
      <div className="mb-1 flex items-center justify-between gap-2 px-1">
        <span className="min-w-0 truncate text-xs font-medium">{project.name}</span>
        {canWrite(workspace.role) ? (
          <Button variant="ghost" size="sm" className="h-6 px-2 text-[10px]" onClick={onAddCheckout}>
            Add checkout
          </Button>
        ) : null}
      </div>
      {project.checkouts.length === 0 ? (
        <p className="px-2 py-2 text-xs text-muted-foreground">No checkouts</p>
      ) : null}
      {project.checkouts.map((checkout) => {
        const daemonProject = checkout.daemonProjectId ? daemonProjects.get(checkout.daemonProjectId) : undefined;
        return (
          <div key={checkout.checkoutId} className="mb-2 rounded border border-border/70 bg-background/40 p-1.5">
            <div className="mb-1 flex items-center gap-2 px-1 text-[10px] text-muted-foreground">
              <MachineBadge machineId={checkout.machineId} />
              <span className="min-w-0 flex-1 truncate">{checkout.path}</span>
            </div>
            {daemonProject ? (
              <ProjectBlock
                project={daemonProject}
                checkout={checkout}
                orgProject={project}
                worktrees={worktrees.get(daemonProject.projectId) ?? []}
                worktreeStatuses={worktreeStatuses}
                sessionsByWorktree={sessionsByWorktree}
                sessionsByProject={sessionsByProject}
                active={active}
                onOpenSession={onOpenSession}
                controller={controller}
              />
            ) : (
              <p className="px-1 py-1 text-[10px] text-muted-foreground">Daemon project pending</p>
            )}
          </div>
        );
      })}
    </div>
  );
}

function NewWorkspaceDialog({ onClose }: { onClose: () => void }) {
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
        <DialogHeader><DialogTitle className="text-sm">New workspace</DialogTitle></DialogHeader>
        <div className="flex flex-col gap-2">
          <Label className="text-xs">Name</Label>
          <input
            aria-label="workspace name"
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

function NewOrgProjectDialog({ workspace, onClose }: { workspace: OrgWorkspaceNode; onClose: () => void }) {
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
          <Label className="text-xs">Name</Label>
          <input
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

function AddCheckoutDialog({ project, onClose }: { project: OrgProjectNode; onClose: () => void }) {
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
          <DialogHeader><DialogTitle className="text-sm">Add checkout</DialogTitle></DialogHeader>
          <div className="flex flex-col gap-2 text-sm">
            <Label className="text-xs">Machine</Label>
            <Select value={machineId} onValueChange={setMachineId}>
              <SelectTrigger aria-label="checkout machine"><SelectValue placeholder="Select machine" /></SelectTrigger>
              <SelectContent>
                {workspaceMachines.map((machine) => (
                  <SelectItem key={machine.machineId} value={machine.machineId}>{machine.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Label className="text-xs">Path</Label>
            <div className="flex gap-2">
              <input
                aria-label="checkout path"
                className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1 text-sm outline-none"
                value={path}
                onChange={(event) => setPath(event.target.value)}
                placeholder="/absolute/path"
              />
              <Button variant="outline" disabled={!machineId} onClick={() => setPickerOpen(true)}>Browse</Button>
            </div>
            {error ? <p className="text-[10px] text-destructive">{error}</p> : null}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={onClose}>Cancel</Button>
              <Button disabled={busy || !machineId || !path.trim()} onClick={() => void submit()}>Add</Button>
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

function groupSessions(sessions: SessionSummary[]): {
  sessionsByWorktree: Map<string, SessionSummary[]>;
  sessionsByProject: Map<string, SessionSummary[]>;
} {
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
  return { sessionsByWorktree, sessionsByProject };
}

function canWrite(role: WorkspaceRole): boolean {
  return role === "owner" || role === "admin" || role === "member";
}

function RoleBadge({ role }: { role: WorkspaceRole }) {
  return <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{role}</span>;
}

function machineForWorkspace(machine: MachineInfo, workspaceId: string): boolean {
  const scoped = machine as MachineInfo & { workspaceId?: string };
  return !scoped.workspaceId || scoped.workspaceId === workspaceId;
}

function AddProjectRow() {
  const controller = useController();
  const machines = useSessionState(useShallow((s) => [...s.machines.values()]));
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState("");
  // §4.2.2: derived from the store rather than hard-coded "local". Resolves to the synthesized
  // local machine in a local context and to the first relay machine in a relay context, where a
  // hard-coded "local" produced a project.add addressed to a machine the pool has no client for.
  const [selectedMachineId, setSelectedMachineId] = useState("");
  const defaultMachineId = machines[0]?.machineId ?? "";
  const machineId = machines.some((machine) => machine.machineId === selectedMachineId)
    ? selectedMachineId
    : defaultMachineId;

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
      <Select value={machineId} onValueChange={setSelectedMachineId}>
        <SelectTrigger aria-label="project machine" className="mb-1 w-full text-xs">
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
            setSelectedMachineId("");
          }}
        >
          Cancel
        </Button>
        <Button
          size="sm"
          disabled={machineId === ""}
          onClick={() => {
            controller.addProject(machineId, path);
            setOpen(false);
            setPath("");
            setSelectedMachineId("");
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
  checkout,
  orgProject,
  worktrees,
  worktreeStatuses,
  sessionsByWorktree,
  sessionsByProject,
  active,
  onOpenSession,
  controller,
}: {
  project: ProjectInfo;
  checkout?: OrgCheckoutInfo;
  orgProject?: OrgProjectNode;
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
  const activeAccount = useSessionState(selectActiveRelayAccount);
  // §4.2.2: the old `project.machineId !== "local"` clause was dead - `activeAccount` is
  // undefined in a local context, and in a relay context the machines map is written solely by
  // the relay registry, so a purely local project can never be `machineKnown` there.
  const canShare = !!activeAccount && machineKnown;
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
      {flowOpen ? <SpawnFlow project={project} checkout={checkout} orgProject={orgProject} onClose={() => setFlowOpen(false)} /> : null}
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
  // The cwd was the fallback label here, which put the same path on every row under a checkout that
  // already names it. `sessionTitle` is the chat list's rule, reused: name, else the first thing the
  // human asked, else a neutral placeholder.
  const title = sessionTitle(session, useSessionState((s) => s.transcripts));
  return (
    <li className={cn("flex items-center gap-2 rounded px-2 py-1", session.sessionId === active && "bg-accent")}>
      <span className={cn("text-[8px]", STATUS[session.status] ?? "text-muted-foreground")}>*</span>
      <button className="min-w-0 flex-1 truncate text-left" onClick={() => onOpenSession(session.sessionId)}>
        {title}
      </button>
      <PresenceAvatars sessionId={session.sessionId} />
      <span className="shrink-0 text-[10px] text-muted-foreground">{session.vendor}</span>
    </li>
  );
}
