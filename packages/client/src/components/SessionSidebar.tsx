import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";

export function SessionSidebar() {
  const controller = useController();
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const active = useSessionState((s) => s.activeSessionId);

  return (
    <div className="sidebar">
      <div className="sidebar-actions">
        <button onClick={() => controller.spawn("claude", ".")}>+ Spawn claude</button>
        <button onClick={() => controller.spawn("codex", ".")}>+ Spawn codex</button>
      </div>
      <ul>
        {sessions.map((s) => (
          <li
            key={s.sessionId}
            className={s.sessionId === active ? "active" : ""}
            onClick={() => controller.openSession(s.sessionId)}
          >
            <span className={`dot status-${s.status}`}>●</span> {s.vendor} · {s.cwd}
          </li>
        ))}
      </ul>
    </div>
  );
}
