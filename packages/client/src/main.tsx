import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { AppProvider } from "./react/context.js";
import { createEngine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController } from "./store/controller.js";
import { BUILTIN_THEMES } from "./theme/builtins/index.js";
import { loadUserThemes, mergeThemes } from "./theme/load.js";
import { tauriThemeReader } from "./theme/tauriThemes.js";
import { startThemeBootstrap } from "./theme/bootstrap.js";
import "./fonts.js";
import "./styles.css";

const store = createSessionStore();
const engine = createEngine();
const controller = createController(store, engine);

// Built-ins apply immediately; user themes merge in once disk read resolves.
store.getState().setAvailableThemes(BUILTIN_THEMES);
startThemeBootstrap(store);
void loadUserThemes(tauriThemeReader(), (m) => console.warn(m)).then((user) => {
  if (user.length) store.getState().setAvailableThemes(mergeThemes(BUILTIN_THEMES, user));
});

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AppProvider value={{ store, controller }}>
      <App />
    </AppProvider>
  </React.StrictMode>,
);
