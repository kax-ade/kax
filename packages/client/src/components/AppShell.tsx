import { useEffect, useState } from "react";
import { ConnectionBar } from "./ConnectionBar.js";
import { WorkspaceRail } from "./WorkspaceRail.js";
import { WorkspaceSidebar } from "./WorkspaceSidebar.js";
import { SettingsModal } from "./SettingsModal.js";
import { MachineOverview } from "./MachineOverview.js";
import { Explorer } from "./Explorer.js";
import { DockArea } from "./DockArea.js";
import { LoginPanel } from "./LoginPanel.js";
import { DaemonUnavailable } from "./DaemonUnavailable.js";
import { DaemonActions } from "./DaemonControls.js";
import { useLocalDaemonControls } from "../daemon/context.js";
import { useKeybindings } from "../hooks/useKeybindings.js";
import { usePlatform } from "../platform/context.js";
import { useController, useSessionState } from "../react/context.js";
import { createRelayRegistry } from "../relay/registry.js";
import type { DockController } from "../dock/controller.js";
import { selectActiveRelayAccount, selectRequiresRelayAuth } from "../store/context.js";

function isScenarioPage(): boolean {
  return typeof window !== "undefined" && window.location.pathname.endsWith("/scenarios.html");
}

export function AppShell() {
  const controller = useController();
  const platform = usePlatform();
  const [dock, setDock] = useState<DockController | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const activeId = useSessionState((s) => s.activeSessionId);
  const session = useSessionState((s) => (activeId ? s.sessions.get(activeId) : undefined));
  const keybindings = useSessionState((s) => s.keybindings);
  // `account` stays for the (correctly relay-scoped) registry effect below.
  const account = useSessionState(selectActiveRelayAccount);
  const setMachines = useSessionState((s) => s.setMachines);
  const applyRegistryEvent = useSessionState((s) => s.applyRegistryEvent);
  const connection = useSessionState((s) => s.connection);
  const connectionError = useSessionState((s) => s.connectionError);
  const daemonUrl = useSessionState((s) => s.daemonUrl);
  const activeContextId = useSessionState((s) => s.active.contextId);
  const activeContextKind = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind);
  // D1: gate on "does this context need a login", never on "is there an active relay account" -
  // the latter is undefined by construction in a local context and pinned the overlay open.
  const requiresRelayAuth = useSessionState((s) => selectRequiresRelayAuth(s, { hasLocalDaemon: platform.hasLocalDaemon }));
  const showLoginPanel = requiresRelayAuth && !isScenarioPage();
  // §4.6.2: only on a hard error, and only for the local context. Never on "disconnected" (the
  // user pressed Disconnect, or boot declined to connect - an error panel would be a lie), nor
  // on "connecting"/"reconnecting" (the ConnectionBar dot already says so).
  const showDaemonUnavailable = !showLoginPanel && activeContextKind === "local" && connection === "error";
  // Inert unless the app entry mounted `LocalDaemonProvider`, so the web build and every unit test
  // keep today's behaviour. Retry re-probes as well as re-dialling (bundled-daemon 7.2).
  const localDaemon = useLocalDaemonControls();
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
          {/* Nothing about the machine list is relay-specific: it is meaningful exactly when
              the active context is live, local or relay. */}
          {connection === "connected" ? <MachineOverview /> : null}
        </WorkspaceSidebar>
        {session ? <Explorer session={session} dock={dock} /> : null}
        <div className="relative min-w-0 flex-1">
          <DockArea onReady={setDock} />
          {showLoginPanel ? (
            <div className="absolute inset-0 z-10 bg-background/95">
              <LoginPanel defaultRelayUrl={activeContextKind === "relay" ? activeContextId : undefined} />
            </div>
          ) : null}
          {showDaemonUnavailable ? (
            <div className="absolute inset-0 z-10 bg-background/95">
              <DaemonUnavailable
                variant={connectionError === undefined ? "no-daemon" : "failed"}
                url={daemonUrl}
                reason={connectionError}
                onRetry={() => {
                  localDaemon.refresh();
                  void controller.connect();
                }}
                // The daemon layer knows things the connection state cannot: a port held by another
                // process reads as "nothing answered", and inviting `cadre up` there is advice that
                // fails the same way. When it has a diagnosis it renders it through `actions`, so
                // the panel drops the invitation and lets the specific reason stand.
                diagnosed={localDaemon.status?.error !== undefined}
                // The bundled-daemon spec's only UI, in the seam local-mode-ux 4.6.3 reserved for
                // it. `DaemonUnavailable` stays unchanged; capability is the caller's to supply.
                actions={<DaemonActions onOpenSettings={() => setSettingsOpen(true)} />}
              />
            </div>
          ) : null}
        </div>
      </div>
      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  );
}
