import { createRoot } from "react-dom/client";
import { SCENARIOS, scenarioSessionSource } from "./registry.js";
import { initWorkbench, setSessionSource } from "../workbench/services.js";
import "../fonts.js";
import "../styles.css";
import "./styles.css";

function ScenarioIndex({ unknownId }: { unknownId?: string }) {
  return (
    <div className="scenario-index">
      <main className="mx-auto flex max-w-4xl flex-col gap-4 px-6 py-8">
        <div>
          <h1 className="font-display text-2xl font-semibold">CADRE GUI Scenarios</h1>
          {unknownId ? (
            <p className="mt-2 text-sm text-destructive">Unknown scenario: {unknownId}</p>
          ) : null}
        </div>
        <ul className="grid gap-2">
          {SCENARIOS.map((scenario) => (
            <li key={scenario.id} className="rounded-md border border-border bg-card p-3">
              <a className="font-medium text-primary" href={`?scenario=${encodeURIComponent(scenario.id)}`}>
                {scenario.title}
              </a>
              <p className="font-mono text-xs text-muted-foreground">{scenario.id}</p>
              <p className="mt-1 text-sm text-muted-foreground">{scenario.description}</p>
            </li>
          ))}
        </ul>
      </main>
    </div>
  );
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

async function markReady(): Promise<void> {
  document.documentElement.removeAttribute("data-scenario-ready");
  await Promise.resolve();
  await nextFrame();
  await nextFrame();
  for (let attempts = 0; attempts < 240 && document.querySelector("[data-scenario-loading]"); attempts += 1) {
    await nextFrame();
  }
  document.documentElement.setAttribute("data-scenario-ready", "true");
}

const scenarioId = new URLSearchParams(window.location.search).get("scenario") ?? undefined;
const scenario = scenarioId ? SCENARIOS.find((item) => item.id === scenarioId) : undefined;
const root = createRoot(document.getElementById("root")!);

// This is a separate rollup entry from src/main.tsx, so it must boot the
// workbench itself: MonacoEditor awaits workbenchReady(), which rejects outright
// if initWorkbench() was never called.
const element = scenario ? scenario.render() : <ScenarioIndex unknownId={scenarioId} />;

// Module-level, not an effect: StrictMode double-invokes effects and Vite HMR
// re-runs them, and VS Code can only be initialized once per page.
//
// After scenario.render(), which is what seeds the store and writes the theme
// tokens onto :root - registerCadreThemes snapshots those tokens, so starting
// the workbench first would register colourless themes and the editor would fall
// back to Monaco's stock palette.
setSessionSource(scenarioSessionSource);
void initWorkbench();

root.render(element);
void markReady();
