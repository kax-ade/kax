import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { AppProvider } from "./react/context.js";
import { platform } from "./platform/index.js";
import { PlatformProvider } from "./platform/context.js";
import { createEngine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController } from "./store/controller.js";
import { bootstrapPlatformThemes } from "./theme/platformBootstrap.js";
import "./fonts.js";
import "./styles.css";

const store = createSessionStore();
const engine = createEngine();
const controller = createController(store, engine);

// Built-ins apply immediately; user themes merge in once disk read resolves.
bootstrapPlatformThemes(store, platform);

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <PlatformProvider value={platform}>
      <AppProvider value={{ store, controller }}>
        <App />
      </AppProvider>
    </PlatformProvider>
  </React.StrictMode>,
);
