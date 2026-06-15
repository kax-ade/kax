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

export function MachineOverview() {
  const controller = useController();
  const machines = useSessionState(useShallow((s) => [...s.machines.values()]));
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const activeSessionId = useSessionState((s) => s.activeSessionId);
  const groups = useMemo(() => groupSessionsByMachine(machines, sessions), [machines, sessions]);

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
            <ul className="mt-1 space-y-0.5">
              {group.sessions.length > 0 ? (
                group.sessions.map((session) => {
                  const cwdName = folderName(session.cwd);
                  return (
                    <li key={session.sessionId}>
                      <button
                        type="button"
                        aria-label={`open ${session.vendor} session ${cwdName} on ${group.machine.name}`}
                        className={cn(
                          "flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1 text-left hover:bg-accent",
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
                })
              ) : (
                <li className="px-5 py-1 text-xs text-muted-foreground">no sessions</li>
              )}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}
