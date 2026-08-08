import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { AppProvider } from "./react/context.js";
import { platform } from "./platform/index.js";
import { PlatformProvider } from "./platform/context.js";
import { LocalDaemonProvider } from "./daemon/context.js";
import { createEngine } from "./engine/engine.js";
import { createSessionStore, type SessionState } from "./store/store.js";
import { createController } from "./store/controller.js";
import { bootConnect } from "./store/boot.js";
import { bootstrapPlatformThemes } from "./theme/platformBootstrap.js";
import { createWorkbenchHost } from "./workbench/host.js";
import { initWorkbench, registerWorkspaceRoot, setSessionSource } from "./workbench/services.js";
import "./fonts.js";
import "./styles.css";

const store = createSessionStore();
const engine = createEngine();
const controller = createController(store, engine);

// Built-ins apply immediately; user themes merge in once disk read resolves.
bootstrapPlatformThemes(store, platform);

/**
 * The machine this GUI runs on. There is no such field in the store, so derive
 * it: the "local" context is the direct daemon connection, i.e. this machine by
 * construction, and cadred names its machine "local" unless started with an
 * explicit id (packages/cli/src/host.ts:118) - the same default the fs layer
 * already assumes (src/fs/index.ts). Prefer the id the daemon actually
 * advertises when it advertises exactly one.
 */
function localMachineId(state: SessionState): string {
  const advertised = [...(state.contexts.get("local")?.machines.keys() ?? [])];
  return advertised.length === 1 ? advertised[0]! : "local";
}

function sessionSnapshot() {
  const s = store.getState();
  return {
    sessions: [...s.sessions.values()].map((x) => ({
      sessionId: x.sessionId,
      cwd: x.cwd,
      machineId: x.machineId,
    })),
    localMachineId: localMachineId(s),
  };
}

// Module-level, not an effect: StrictMode double-invokes effects and Vite HMR
// re-runs them, and VS Code can only be initialized once per page.
setSessionSource(sessionSnapshot);

/**
 * The `.monaco-workbench` host, built **imperatively before React**.
 *
 * This ordering is the whole point of the cutover's initialization design:
 * `initialize()` needs a real element, VS Code appends its overlays to it, and
 * React must not own it. Building it from an effect would be circular (the node
 * does not exist until React commits) and would make StrictMode's double-invoke
 * a correctness bug rather than a nuisance. `#root` from index.html is adopted
 * and moved inside, so React mounts *within* the workbench element.
 */
const host = createWorkbenchHost();
void initWorkbench(host);

/**
 * Register each local session root with the `cadre://` provider as it appears.
 *
 * VS Code has one workspace per page, so the *workspace folder* is fixed at
 * initialize time (changing it would change the storage scope that restores the
 * editor layout). Registering the roots is still worth doing: it is what makes a
 * file under a second checkout readable at all, rather than 404 from the
 * provider's own root check.
 */
store.subscribe(() => {
  const { sessions, localMachineId: local } = sessionSnapshot();
  for (const session of sessions) {
    if (session.machineId !== local || !session.cwd) continue;
    void registerWorkspaceRoot(session.machineId, session.cwd);
  }
});

// D9: outside React on purpose. StrictMode double-invokes effects, and switchContext starts with
// `await disconnectEngine()`, so an AppShell effect would race connect against disconnect. Runs
// after the workbench session source is registered, so a session that opens immediately after the
// boot connect already has somewhere to resolve its URIs from.
void bootConnect(store, controller, platform);

createRoot(host.root).render(
  <React.StrictMode>
    <PlatformProvider value={platform}>
      <AppProvider value={{ store, controller }}>
        {/*
          One probe loop for the app, mounted at the entry rather than inside a component so no
          surface can start a second one (bundled-daemon 7.2). `platform.localDaemon` is `null` on
          the web build, which makes the whole thing inert.
        */}
        <LocalDaemonProvider daemon={platform.localDaemon} onRunning={() => void controller.connect()}>
          <App />
        </LocalDaemonProvider>
      </AppProvider>
    </PlatformProvider>
  </React.StrictMode>,
);
