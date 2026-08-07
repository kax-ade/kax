import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import { groupSessionsByMachine } from "./machine-overview.js";

const STATUS: Record<string, string> = {
  running: "bg-ok",
  ended: "bg-muted-foreground",
  error: "bg-destructive",
};

function folderName(path: string): string {
  return path.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || path;
}

/** A heading earns its row only when it distinguishes one group from another. */
function showProjectHeadings(projects: { projectId: string | null }[]): boolean {
  return projects.length > 1 || projects[0]?.projectId !== null;
}

export function MachineOverview() {
  const controller = useController();
  const machines = useSessionState(useShallow((s) => [...s.machines.values()]));
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const projects = useSessionState(useShallow((s) => [...s.projects.values()]));
  const activeSessionId = useSessionState((s) => s.activeSessionId);
  const groups = useMemo(
    () => groupSessionsByMachine(machines, sessions, projects),
    [machines, sessions, projects],
  );

  return (
    <section aria-label="machine overview" className="min-w-0 p-2 text-sm">
      <h2 className="px-1 pb-2 text-[10px] uppercase tracking-wider text-muted-foreground">Machines</h2>
      <div className="space-y-3">
        {groups.map((group) => (
          <div key={group.machine.machineId}>
            <div className="flex min-w-0 items-center gap-2 px-1">
              <span
                aria-label={group.machine.online ? "online" : "offline"}
                className={cn("h-2 w-2 shrink-0 rounded-full", group.machine.online ? "bg-ok" : "bg-muted-foreground")}
              />
              <span className="min-w-0 truncate text-xs font-medium text-foreground">{group.machine.name}</span>
            </div>
            {group.machine.capabilities.length > 0 ? (
              <div className="flex flex-wrap gap-1 px-5 py-1">
                {group.machine.capabilities.map((capability) => (
                  <span key={capability} className="rounded border border-border px-1 text-[10px] text-muted-foreground">
                    {capability}
                  </span>
                ))}
              </div>
            ) : null}
            {group.projects.length > 0 ? (
              group.projects.map((project) => (
                <div key={project.projectId ?? "__none"} className="mt-1">
                  {/* One machine's sessions are almost always spread across several checkouts, so
                      the project is the heading that makes the list navigable. Suppressed when the
                      only group is the project-less one: a lone "No project" heading over every
                      session names nothing and just adds a row. */}
                  {showProjectHeadings(group.projects) ? (
                    <h3
                      className="px-5 pt-1 text-[10px] uppercase tracking-wider text-muted-foreground"
                      title={project.projectId === null ? "Sessions that name no project" : project.name}
                    >
                      {project.name}
                    </h3>
                  ) : null}
                  <ul className="space-y-0.5">
                    {project.sessions.map((session) => {
                      const cwdName = folderName(session.cwd);
                      return (
                        <li key={session.sessionId}>
                          <button
                            type="button"
                            aria-label={`open ${session.vendor} session ${cwdName} on ${group.machine.name}`}
                            className={cn(
                              "flex w-full min-w-0 items-start gap-2 rounded-md py-1 pl-5 pr-2 text-left hover:bg-accent",
                              session.sessionId === activeSessionId && "bg-accent",
                            )}
                            onClick={() => controller.openSession(session.sessionId)}
                          >
                            <span
                              aria-label={`${session.status} session`}
                              className={cn("mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full", STATUS[session.status] ?? "bg-muted-foreground")}
                            />
                            <span className="min-w-0 flex-1">
                              <span className="font-medium">{session.vendor}</span>
                              <span className="ml-2 text-foreground">{cwdName}</span>
                              {session.class === "human-started" ? (
                                <span
                                  role="img"
                                  aria-label="read-only"
                                  className="ml-1 rounded border border-border px-1 text-[10px] text-muted-foreground"
                                >
                                  read-only
                                </span>
                              ) : null}
                              <span title={session.cwd} className="block truncate text-[10px] text-muted-foreground">
                                {session.cwd}
                              </span>
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))
            ) : (
              <ul className="mt-1">
                <li className="px-5 py-1 text-xs text-muted-foreground">no sessions</li>
              </ul>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
