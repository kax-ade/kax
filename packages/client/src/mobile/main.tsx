import React from "react";
import { createRoot } from "react-dom/client";
import { ErrorBoundary, installGlobalErrorReporting } from "../components/ErrorBoundary.js";
import { AppProvider } from "../react/context.js";
import { webPlatform } from "../platform/platform.web.js";
import { PlatformProvider } from "../platform/context.js";
import { LocalDaemonProvider } from "../daemon/context.js";
import { createEngine } from "../engine/engine.js";
import {
  adoptConfig, adoptCredentials, bootWritesSettings, configWritesSettled, createSessionStore,
  forgetLocalSettings, persistSettingsNow, resolveSettings,
} from "../store/store.js";
import { resolveCredentials } from "../store/credentials.js";
import { createController } from "../store/controller.js";
import { createRelaySnapshotStore } from "../store/relaySnapshot.js";
import { bootConnect } from "../store/boot.js";
import { bootstrapPlatformThemes } from "../theme/platformBootstrap.js";
import { startI18nBootstrap } from "../i18n/bootstrap.js";
import { clearWorkbenchProblem, reportWorkbenchProblem } from "../workbench/problems.js";
import { noteTransportLine } from "../diagnostics/clientLog.js";
import { createNotifier } from "../notifications/notifier.js";
import { MobileShell } from "./MobileShell.js";
import { registerServiceWorker } from "./pwa.js";
import { onForeground } from "./foreground.js";
import "../fonts.js";
import "../styles.css";
// The phone shell's own styles, here rather than in `MobileShell`: CSS is imported by entry files
// only, so the scenario registry stays loadable in Node (the Playwright screenshot spec reads it).
import "./mobile.css";

installGlobalErrorReporting();

/**
 * The phone entry (`mobile.html`): the desktop boot **without the workbench**.
 *
 * `main.tsx` builds the `.monaco-workbench` host before React and starts VS Code's service graph,
 * which is megabytes of script a phone would download only to lay out an editor part it never
 * shows. Everything a chat needs -- the store, the engine, the controller, the relay transport --
 * lives outside that graph, so this entry runs the same sequence and stops there.
 *
 * Always the **web** platform, whatever the build target: a phone has no local daemon and no Tauri
 * host, so it reaches every machine through the relay, exactly as the browser build does
 * (docs/known-limitations.md, "Browser build").
 *
 * The ordering below is `main.tsx`'s and the reasons are written there: config before credentials,
 * `adoptCredentials` before `adoptConfig`, and the `localStorage` copy cleared only once the write
 * that replaces it has landed.
 *
 * What is deliberately left out: the plugin host (plugin frames open as workbench editors, and
 * there is none), and the workspace-root and file-decoration sync (both feed the workbench).
 */
async function main(): Promise<void> {
  const platform = webPlatform;
  const resolvedSettings = await resolveSettings(platform.config);
  const resolvedCredentials = await resolveCredentials(platform.credentials, resolvedSettings.settings.servers);
  const store = createSessionStore({
    servers: adoptCredentials(resolvedCredentials),
    settings: adoptConfig(resolvedSettings, platform.config),
    credentials: resolvedCredentials.external ? platform.credentials : undefined,
  });
  if (bootWritesSettings(resolvedCredentials, resolvedSettings)) persistSettingsNow(store);
  if (resolvedSettings.migrated && (await configWritesSettled())) forgetLocalSettings();

  const engine = createEngine();
  const controller = createController(store, engine, {
    onProblem: (what, detail) => { reportWorkbenchProblem(what, detail); },
    onProblemResolved: (what) => { clearWorkbenchProblem(what); },
    onKeyAccessLog: (line) => { console.warn(`[cadre] ${line}`); },
    onRelayLog: (line) => { noteTransportLine(line); },
    snapshots: createRelaySnapshotStore(platform.config),
  });

  bootstrapPlatformThemes(store, platform);
  startI18nBootstrap(store);

  if (platform.notifications !== undefined) {
    let navigation = 0;
    createNotifier({
      store,
      engine,
      sink: platform.notifications,
      navigate: ({ contextId, sessionId }) => {
        const mine = ++navigation;
        void (async () => {
          if (store.getState().active.contextId !== contextId) await controller.switchContext({ contextId });
          if (mine !== navigation || store.getState().active.contextId !== contextId) return;
          store.getState().setActiveDraft(undefined);
          controller.openSession(sessionId);
        })().catch((error: unknown) => {
          reportWorkbenchProblem("Could not open the session", error);
        });
      },
    });
  }

  void bootConnect(store, controller, platform);
  // Back from the background: check the connection now rather than at the next heartbeat. A
  // reconnect it triggers re-attaches every open chat from the last event it holds.
  onForeground(() => engine.resume?.());

  const host = document.getElementById("root");
  if (!host) throw new Error("mobile.html has no #root to mount into");
  createRoot(host).render(
    <React.StrictMode>
      <ErrorBoundary label="the app" offerReload>
        <PlatformProvider value={platform}>
          <AppProvider value={{ store, controller }}>
            <LocalDaemonProvider daemon={null}>
              <MobileShell />
            </LocalDaemonProvider>
          </AppProvider>
        </PlatformProvider>
      </ErrorBoundary>
    </React.StrictMode>,
  );

  registerServiceWorker();
}

void main();
