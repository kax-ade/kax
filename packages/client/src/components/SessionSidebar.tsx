import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";

const STATUS: Record<string, string> = {
  running: "text-ok",
  ended: "text-muted-foreground",
  error: "text-destructive",
};

export function SessionSidebar() {
  const controller = useController();
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const active = useSessionState((s) => s.activeSessionId);

  return (
    <div className="w-56 shrink-0 overflow-y-auto border-r border-border bg-card p-2">
      <div className="flex gap-2 px-1 pb-2">
        <button className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent" onClick={() => controller.spawn("claude", ".")}>+ claude</button>
        <button className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent" onClick={() => controller.spawn("codex", ".")}>+ codex</button>
      </div>
      <ul className="space-y-0.5">
        {sessions.map((s) => (
          <li
            key={s.sessionId}
            className={cn(
              "flex cursor-pointer items-start gap-2 rounded-md px-2 text-sm",
              s.sessionId === active && "bg-accent",
            )}
            style={{ paddingTop: "var(--row-py)", paddingBottom: "var(--row-py)" }}
            onClick={() => controller.openSession(s.sessionId)}
          >
            <span className={cn("mt-1 text-[8px]", STATUS[s.status] ?? "text-muted-foreground")}>●</span>
            <span>
              <span className="font-medium">{s.vendor}</span>{" "}
              <span className="text-muted-foreground">· {s.cwd}</span>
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
        ))}
      </ul>
    </div>
  );
}
