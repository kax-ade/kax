import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { AppProvider } from "./react/context.js";
import { platform } from "./platform/index.js";
import { PlatformProvider } from "./platform/context.js";
import { LocalDaemonProvider } from "./daemon/context.js";
import { createEngine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController } from "./store/controller.js";
import { bootConnect } from "./store/boot.js";
import { bootstrapPlatformThemes } from "./theme/platformBootstrap.js";
import "./fonts.js";
import "./styles.css";

const store = createSessionStore();
const engine = createEngine();
const controller = createController(store, engine);

// Built-ins apply immediately; user themes merge in once disk read resolves.
bootstrapPlatformThemes(store, platform);

// D9: outside React on purpose. StrictMode double-invokes effects, and switchContext starts with
// `await disconnectEngine()`, so an AppShell effect would race connect against disconnect.
void bootConnect(store, controller, platform);

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <PlatformProvider value={platform}>
      <AppProvider value={{ store, controller }}>
        {/*
          One probe loop for the app, mounted at the entry rather than inside a component so no
          surface can start a second one (bundled-daemon 7.2). `platform.localDaemon` is `null` on
          the web build, which makes the whole thing inert.

          A start that reports `running` reconnects through the existing `connectLocal`, which
          claims its own generation - no second connection path is introduced. Nothing here stops
          the daemon when the window closes (D3): it must outlive the app.
        */}
        <LocalDaemonProvider daemon={platform.localDaemon} onRunning={() => void controller.connect()}>
          <App />
        </LocalDaemonProvider>
      </AppProvider>
    </PlatformProvider>
  </React.StrictMode>,
);
