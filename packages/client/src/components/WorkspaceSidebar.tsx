import type { ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import type { SessionSummary } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import { SessionSpawnControls } from "./SessionSpawnControls.js";

const STATUS: Record<string, string> = { running: "bg-ok", ended: "bg-muted-foreground", error: "bg-destructive" };
const UNGROUPED = "__ungrouped__";

export function WorkspaceSidebar({ onOpenSession, children }: { onOpenSession: (sessionId: string) => void; children?: ReactNode }) {
  const controller = useController();
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const machines = useSessionState((s) => s.machines);
  const relayUser = useSessionState((s) => s.relayUser);
  const workspaces = useSessionState(useShallow((s) => s.workspaces));
  const active = useSessionState((s) => s.activeSessionId);
  const createWorkspace = useSessionState((s) => s.createWorkspace);
  const renameWorkspace = useSessionState((s) => s.renameWorkspace);
  const deleteWorkspace = useSessionState((s) => s.deleteWorkspace);
  const assignSession = useSessionState((s) => s.assignSession);

  const groupOf = new Map<string, string>();
  for (const w of workspaces) for (const id of w.sessionIds) groupOf.set(id, w.id);

  const groups: { id: string; name: string; sessions: SessionSummary[] }[] = [
    ...workspaces.map((w) => ({ id: w.id, name: w.name, sessions: sessions.filter((s) => groupOf.get(s.sessionId) === w.id) })),
    { id: UNGROUPED, name: "Ungrouped", sessions: sessions.filter((s) => !groupOf.has(s.sessionId)) },
  ];

  return (
    <div className="scrollbar-monaco w-60 shrink-0 overflow-y-auto border-r border-border bg-card p-2 text-sm">
      <SessionSpawnControls controller={controller} relayUser={relayUser} machines={machines} />
      <div className="flex items-center justify-between px-1 pb-2">
        <span className="text-[10px] uppercase tracking-wider text-muted-foreground">Workspaces</span>
        <button aria-label="new workspace" className="rounded border border-border px-1 text-xs hover:bg-accent" onClick={() => createWorkspace(`Workspace ${workspaces.length + 1}`)}>+</button>
      </div>
      {groups.map((g) => (
        <div key={g.id} className="mb-2">
          <div className="flex items-center gap-1 px-1">
            {g.id === UNGROUPED ? (
              <span className="text-xs font-medium text-muted-foreground">{g.name}</span>
            ) : (
              <>
                <input
                  aria-label={`rename ${g.id}`}
                  className="w-full bg-transparent text-xs font-medium outline-none focus:underline"
                  defaultValue={g.name}
                  onBlur={(e) => renameWorkspace(g.id, e.target.value.trim() || g.name)}
                />
                <button aria-label={`delete ${g.id}`} className="text-muted-foreground hover:text-destructive" onClick={() => deleteWorkspace(g.id)}>x</button>
              </>
            )}
          </div>
          <ul className="mt-1">
            {g.sessions.map((s) => {
              const machineName = machines.get(s.machineId)?.name ?? s.machineId;
              return (
                <li key={s.sessionId} className={cn("flex items-center gap-2 rounded px-2 py-1", s.sessionId === active && "bg-accent")}>
                  <span className={cn("h-1.5 w-1.5 rounded-full", STATUS[s.status] ?? "bg-muted-foreground")} />
                  <button className="min-w-0 flex-1 truncate text-left" onClick={() => onOpenSession(s.sessionId)}>
                    {s.vendor} - {machineName} - ~{s.cwd}
                  </button>
                  <select
                    aria-label={`assign ${s.sessionId}`}
                    className="rounded border border-border bg-background text-[10px]"
                    value={groupOf.get(s.sessionId) ?? UNGROUPED}
                    onChange={(e) => assignSession(s.sessionId, e.target.value === UNGROUPED ? null : e.target.value)}
                  >
                    <option value={UNGROUPED}>-</option>
                    {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                  </select>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      {children}
    </div>
  );
}
