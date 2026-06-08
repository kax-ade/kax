import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { AppProvider } from "./react/context.js";
import { createEngine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController } from "./store/controller.js";
import "./styles.css";

const store = createSessionStore();
const engine = createEngine();
const controller = createController(store, engine);

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AppProvider value={{ store, controller }}>
      <App />
    </AppProvider>
  </React.StrictMode>,
);
