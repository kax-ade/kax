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
import {
  initWorkbench,
  setSessionSource,
  setWorkbenchFileSystems,
  syncWorkspaceRoots,
} from "./workbench/services.js";
import { createDaemonFileSystem, createDaemonFsClient } from "./fs/index.js";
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
 * explicit id (packages/cli/src/host.ts:118). Prefer the id the daemon actually
 * advertises when it advertises exactly one - that is the id every `fs.*` command
 * has to address.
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
 * Every file the workbench shows comes down the daemon connection (D1) - including this machine's.
 *
 * One client for the page, subscribed to the engine once, so it survives a transport swap
 * (local -> relay) without re-registering; one seam per machine on top of it, cached by
 * `services.ts`. There is no Tauri filesystem left to fall back to, which is the point: the
 * capability in `src-tauri/capabilities/default.json` no longer grants the webview the disk.
 */
const fsClient = createDaemonFsClient(engine);
const machineFileSystems = new Map<string, ReturnType<typeof createDaemonFileSystem>>();
setWorkbenchFileSystems((machineId) => {
  const key = machineId.toLowerCase();
  let fs = machineFileSystems.get(key);
  if (!fs) {
    fs = createDaemonFileSystem(fsClient, machineId);
    machineFileSystems.set(key, fs);
  }
  return fs;
});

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
 * Keep the Explorer's roots in step with the open local sessions.
 *
 * Each distinct local session root becomes a workspace folder, so a user driving
 * two checkouts sees both trees rather than whichever session happened to start
 * first. The workspace *identity* is a constant (see `WORKSPACE_CONFIG_URI`), so
 * this never touches the storage scope the editor layout restores from.
 */
function localRootSignature(): string {
  const { sessions, localMachineId: local } = sessionSnapshot();
  return [
    ...new Set(
      sessions
        .filter((session) => session.machineId === local && session.cwd)
        .map((session) => `${session.machineId}|${session.cwd}`),
    ),
  ]
    .sort()
    .join("\n");
}

/**
 * The session set the workspace is known to reflect, and whether a
 * reconciliation is in flight.
 *
 * Two guards, for two different reasons. The **signature** keeps this off the hot
 * path: `store.subscribe` fires for every transcript line, and reconciling reads
 * the filesystem seam and rewrites the workspace configuration. The **in-flight**
 * flag stops a burst of notifications during one reconciliation from queueing a
 * sync each.
 *
 * The signature is recorded only when the sync reports success. A failed one
 * leaves the workspace half-reconciled - `addFolders` and `removeFolders` are two
 * calls - and remembering it as applied would make that state permanent; leaving
 * it unrecorded means the next store change recomputes the diff against what the
 * workspace actually holds and finishes the job.
 */
let syncedRoots: string | undefined;
let syncingRoots = false;
store.subscribe(() => {
  if (syncingRoots) return;
  const signature = localRootSignature();
  if (signature === syncedRoots) return;
  syncingRoots = true;
  void syncWorkspaceRoots().then((ok) => {
    syncingRoots = false;
    if (ok) syncedRoots = signature;
  });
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
