import { createRoot } from "react-dom/client";
import { SCENARIOS, scenarioWorkspaceSource } from "./registry.js";
import { createWorkbenchHost, isWorkbenchStarted } from "../workbench/host.js";
import { forceWindowsPathSemantics } from "../workbench/hostPlatform.js";
import { initWorkbench, setWorkspaceSource } from "../workbench/services.js";
import "../fonts.js";
import "../styles.css";
import "./styles.css";

// Before anything reads a fixture path (the first `scenario.render()` already routes
// `C:/work/cadre` through `toUriPath`): the fixtures are Windows paths by design, so the
// scenario page pins Windows path semantics instead of asking the host. Without this a
// workbench scenario boots on the Windows dev machine and dies at boot on macOS/Linux -
// the e2e suite and every screenshot would be a function of the developer's laptop.
forceWindowsPathSemantics(true);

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
  // Raised from 240 with the views cutover: a workbench scenario waits for the
  // whole service graph to initialize, the parts to attach and a file to open,
  // which is comfortably more than the four seconds 240 frames allowed.
  for (let attempts = 0; attempts < 2400 && document.querySelector("[data-scenario-loading]"); attempts += 1) {
    await nextFrame();
  }
  await workbenchParts();
  document.documentElement.setAttribute("data-scenario-ready", "true");
}

/**
 * Any scenario that renders the whole app now mounts VS Code parts, and those
 * attach from a React effect after `initialize()` resolves - which is long after
 * React's first commit. Without this wait a screenshot of, say, `local-boot`
 * captures an empty sidebar and an empty editor area, while the Playwright
 * assertions on the same scenario pass because they auto-retry. The shot and the
 * gate would then disagree about the same page, which is worse than either being
 * wrong.
 *
 * Bounded, and keyed on the wrapper React renders: a scenario with no workbench
 * (a bare component, the index page) skips it entirely.
 */
async function workbenchParts(): Promise<void> {
  if (!document.querySelector("[data-workbench-part]")) return;
  // A scenario that deliberately does not start the workbench (`startsWorkbench: false`) has no part
  // coming, and waiting for one would spend the entire 2400-frame budget proving it. The empty boxes
  // *are* the subject there.
  if (!isWorkbenchStarted()) return;
  const mounted = () =>
    [...document.querySelectorAll("[data-workbench-part]")].every((slot) => slot.querySelector(".part"));
  for (let attempts = 0; attempts < 2400 && !mounted(); attempts += 1) await nextFrame();
  // One more frame so the part has laid out at its real size, not at zero.
  await nextFrame();
  await nextFrame();
}

const scenarioId = new URLSearchParams(window.location.search).get("scenario") ?? undefined;
const scenario = scenarioId ? SCENARIOS.find((item) => item.id === scenarioId) : undefined;

// The `.monaco-workbench` host, built imperatively before React for the same
// reason as in src/main.tsx: VS Code appends its overlays to it and React must
// not own that element. `#root` from scenarios.html is adopted and moved inside.
const host = createWorkbenchHost();
const root = createRoot(host.root);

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
setWorkspaceSource(scenarioWorkspaceSource);
// `startsWorkbench: false` is the failed-start scenario: it needs the shell *without* a workbench
// behind it, which is the state that produced two blank rectangles. `.catch` because the scenario
// page has no retry surface of its own - the app's is in `src/main.tsx` - and an unhandled rejection
// here would be reported as a scenario failure rather than as the boot failure it is.
if (scenario?.startsWorkbench !== false) {
  initWorkbench(host).catch((error: unknown) => {
    console.error("[cadre] the scenario page could not start the workbench", error);
  });
}

root.render(element);
void markReady();
