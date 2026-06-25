import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import { selectActiveRelayAccount } from "../store/context.js";
import { cn } from "../lib/utils.js";
import { SessionSpawnControls } from "./SessionSpawnControls.js";

const STATUS: Record<string, string> = {
  running: "bg-ok",
  ended: "bg-muted-foreground",
  error: "bg-destructive",
};

export function SessionSidebar() {
  const controller = useController();
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const machines = useSessionState((s) => s.machines);
  const account = useSessionState(selectActiveRelayAccount);
  const active = useSessionState((s) => s.activeSessionId);

  return (
    <div className="w-56 shrink-0 overflow-y-auto border-r border-border bg-card p-2">
      <SessionSpawnControls controller={controller} relayAccount={account} machines={machines} />
      <ul className="space-y-0.5">
        {sessions.map((s) => {
          const machineName = machines.get(s.machineId)?.name ?? s.machineId;
          return (
            <li
              key={s.sessionId}
              className={cn(
                "flex cursor-pointer items-start gap-2 rounded-md px-2 text-sm",
                s.sessionId === active && "bg-accent",
              )}
              style={{ paddingTop: "var(--row-py)", paddingBottom: "var(--row-py)" }}
              onClick={() => controller.openSession(s.sessionId)}
            >
              <span className={cn("mt-1 h-1.5 w-1.5 rounded-full", STATUS[s.status] ?? "bg-muted-foreground")} />
              <span className="min-w-0">
                <span className="font-medium">{s.vendor}</span>{" "}
                <span className="text-muted-foreground">- {machineName} - {s.cwd}</span>
                {s.class === "human-started" ? (
                  <span
                    role="img"
                    aria-label="read-only"
                    className="ml-1 rounded border border-border px-1 text-[10px] text-muted-foreground"
                  >
                    read-only
                  </span>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
