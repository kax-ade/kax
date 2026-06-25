import { useEffect, useState } from "react";
import { ConnectionBar } from "./ConnectionBar.js";
import { WorkspaceRail } from "./WorkspaceRail.js";
import { WorkspaceSidebar } from "./WorkspaceSidebar.js";
import { SettingsModal } from "./SettingsModal.js";
import { MachineOverview } from "./MachineOverview.js";
import { Explorer } from "./Explorer.js";
import { DockArea } from "./DockArea.js";
import { LoginPanel } from "./LoginPanel.js";
import { useKeybindings } from "../hooks/useKeybindings.js";
import { useController, useSessionState } from "../react/context.js";
import { createRelayRegistry } from "../relay/registry.js";
import type { DockController } from "../dock/controller.js";
import { selectActiveRelayAccount } from "../store/context.js";

function isScenarioPage(): boolean {
  return typeof window !== "undefined" && window.location.pathname.endsWith("/scenarios.html");
}

export function AppShell() {
  const controller = useController();
  const [dock, setDock] = useState<DockController | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const activeId = useSessionState((s) => s.activeSessionId);
  const session = useSessionState((s) => (activeId ? s.sessions.get(activeId) : undefined));
  const keybindings = useSessionState((s) => s.keybindings);
  const account = useSessionState(selectActiveRelayAccount);
  const setMachines = useSessionState((s) => s.setMachines);
  const applyRegistryEvent = useSessionState((s) => s.applyRegistryEvent);
  const showLoginPanel = account === undefined && !isScenarioPage();
  useKeybindings(dock, keybindings);

  // Open or focus the active session's dock tab whenever the active session changes.
  useEffect(() => {
    if (dock && activeId) dock.openSession(activeId);
  }, [dock, activeId]);

  useEffect(() => {
    if (!account) return;
    const registry = createRelayRegistry({
      relayUrl: account.relayUrl,
      identity: { userId: account.userId, publicKey: account.publicKey, secretKey: account.secretKey },
      onMachines: (machines) => setMachines(machines, account.relayUrl),
      onRegistryEvent: (event) => applyRegistryEvent(event, account.relayUrl),
    });
    registry.start().catch(() => undefined);
    return () => registry.stop();
  }, [account, setMachines, applyRegistryEvent]);

  return (
    <div className="flex h-screen flex-col bg-background text-foreground">
      <ConnectionBar />
      <div className="flex min-h-0 flex-1">
        <WorkspaceRail />
        <WorkspaceSidebar
          onOpenSession={(id) => controller.openSession(id)}
          onOpenSettings={() => setSettingsOpen(true)}
        >
          {account ? <MachineOverview /> : null}
        </WorkspaceSidebar>
        {session ? <Explorer session={session} dock={dock} /> : null}
        <div className="relative min-w-0 flex-1">
          <DockArea onReady={setDock} />
          {showLoginPanel ? (
            <div className="absolute inset-0 z-10 bg-background/95">
              <LoginPanel />
            </div>
          ) : null}
        </div>
      </div>
      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  );
}
