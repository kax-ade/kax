import { useEffect, useState } from "react";
import { ConnectionBar } from "./ConnectionBar.js";
import { WorkspaceSidebar } from "./WorkspaceSidebar.js";
import { SettingsModal } from "./SettingsModal.js";
import { MachineOverview } from "./MachineOverview.js";
import { Explorer } from "./Explorer.js";
import { DockArea } from "./DockArea.js";
import { useKeybindings } from "../hooks/useKeybindings.js";
import { useController, useSessionState } from "../react/context.js";
import { createRelayRegistry } from "../relay/registry.js";
import type { DockController } from "../dock/controller.js";

export function AppShell() {
  const controller = useController();
  const [dock, setDock] = useState<DockController | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const activeId = useSessionState((s) => s.activeSessionId);
  const session = useSessionState((s) => (activeId ? s.sessions.get(activeId) : undefined));
  const keybindings = useSessionState((s) => s.keybindings);
  const relayUser = useSessionState((s) => s.relayUser);
  const setMachines = useSessionState((s) => s.setMachines);
  const applyRegistryEvent = useSessionState((s) => s.applyRegistryEvent);
  useKeybindings(dock, keybindings);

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
        <WorkspaceSidebar
          onOpenSession={(id) => controller.openSession(id)}
          onOpenSettings={() => setSettingsOpen(true)}
        >
          {relayUser ? <MachineOverview /> : null}
        </WorkspaceSidebar>
        {session ? <Explorer session={session} dock={dock} /> : null}
        <div className="min-w-0 flex-1">
          <DockArea onReady={setDock} />
        </div>
      </div>
      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  );
}
