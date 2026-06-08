import { useEffect, useMemo, useState } from "react";
import { ConnectionBar } from "./ConnectionBar.js";
import { WorkspaceSidebar } from "./WorkspaceSidebar.js";
import { FileTree } from "./FileTree.js";
import { DockArea } from "./DockArea.js";
import { useController, useSessionState } from "../react/context.js";
import { createLocalFileSystem } from "../fs/local.js";
import type { DockController } from "../dock/controller.js";

export function AppShell() {
  const controller = useController();
  const [dock, setDock] = useState<DockController | null>(null);
  const activeId = useSessionState((s) => s.activeSessionId);
  const session = useSessionState((s) => (activeId ? s.sessions.get(activeId) : undefined));

  // v1: every session the GUI sees runs on the local daemon's machine.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const fs = useMemo(() => (session ? createLocalFileSystem(session.cwd) : null), [session?.cwd]);

  // Open/refresh the dock's single session tab whenever the active session changes.
  useEffect(() => {
    if (dock && activeId) dock.openSession(activeId);
  }, [dock, activeId]);

  return (
    <div className="flex h-screen flex-col bg-background text-foreground">
      <ConnectionBar />
      <div className="flex min-h-0 flex-1">
        <WorkspaceSidebar onOpenSession={(id) => controller.openSession(id)} />
        {session && fs ? (
          <div className="w-60 shrink-0 overflow-y-auto border-r border-border bg-card">
            <div className="px-2 py-1 text-[10px] uppercase tracking-wider text-muted-foreground">{session.cwd}</div>
            <FileTree fs={fs} root={session.cwd} onOpenFile={(p) => dock?.openFile(session.sessionId, p)} />
          </div>
        ) : null}
        <div className="min-w-0 flex-1">
          <DockArea onReady={setDock} />
        </div>
      </div>
    </div>
  );
}
