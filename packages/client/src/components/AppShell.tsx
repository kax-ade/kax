import { useEffect, useMemo, useState } from "react";
import { ConnectionBar } from "./ConnectionBar.js";
import { WorkspaceSidebar } from "./WorkspaceSidebar.js";
import { MachineOverview } from "./MachineOverview.js";
import { FileTree } from "./FileTree.js";
import { DockArea } from "./DockArea.js";
import { useKeybindings } from "../hooks/useKeybindings.js";
import { useController, useSessionState } from "../react/context.js";
import { createLocalFileSystem } from "../fs/local.js";
import { createRelayRegistry } from "../relay/registry.js";
import type { DockController } from "../dock/controller.js";

function folderName(p: string): string {
  return p.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || p;
}

export function AppShell() {
  const controller = useController();
  const [dock, setDock] = useState<DockController | null>(null);
  const activeId = useSessionState((s) => s.activeSessionId);
  const session = useSessionState((s) => (activeId ? s.sessions.get(activeId) : undefined));
  const keybindings = useSessionState((s) => s.keybindings);
  const relayUser = useSessionState((s) => s.relayUser);
  const setMachines = useSessionState((s) => s.setMachines);
  const applyRegistryEvent = useSessionState((s) => s.applyRegistryEvent);
  useKeybindings(dock, keybindings);

  // v1: every session the GUI sees runs on the local daemon's machine.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const fs = useMemo(() => (session ? createLocalFileSystem(session.cwd) : null), [session?.cwd]);

  // Open or focus the active session's dock tab whenever the active session changes.
  useEffect(() => {
    if (dock && activeId) dock.openSession(activeId);
  }, [dock, activeId]);

  useEffect(() => {
    if (!relayUser) return;
    const registry = createRelayRegistry({
      relayUrl: relayUser.relayUrl,
      identity: { userId: relayUser.userId, publicKey: relayUser.publicKey, secretKey: relayUser.secretKey },
      onMachines: setMachines,
      onRegistryEvent: applyRegistryEvent,
    });
    registry.start().catch(() => undefined);
    return () => registry.stop();
  }, [relayUser]);

  return (
    <div className="flex h-screen flex-col bg-background text-foreground">
      <ConnectionBar />
      <div className="flex min-h-0 flex-1">
        <WorkspaceSidebar onOpenSession={(id) => controller.openSession(id)}>
          {relayUser ? <MachineOverview /> : null}
        </WorkspaceSidebar>
        {session && fs ? (
          <div className="scrollbar-monaco w-60 shrink-0 overflow-y-auto border-r border-border bg-card">
            <div className="flex items-baseline gap-2 px-2 py-1" title={session.cwd}>
              <span className="shrink-0 text-xs font-medium text-foreground">{folderName(session.cwd)}</span>
              <span className="truncate text-[10px] text-muted-foreground">{session.cwd}</span>
            </div>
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
