import { useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { ContentContextMenu } from "../components/ContentContextMenu.js";
import { SCENARIOS, scenarioWorkspaceSource } from "./registry.js";
import { createWorkbenchHost } from "../workbench/host.js";
import { initWorkbench, setWorkspaceSource } from "../workbench/services.js";
import { resolvePluginFrameLoader } from "../workbench/pluginFrameLoader.js";
import { setPluginAssetSource } from "../workbench/pluginAssets.js";
import { PANEL_FIXTURE_FRAMES, PANEL_FIXTURE_PLUGIN_ID } from "./pluginPanelFixture.js";
import { resetPluginHostRuntime } from "../plugins/hostRuntime.js";
import "../fonts.js";
import "../styles.css";
import "./styles.css";
import "../mobile/mobile.css";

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
            <li key={scenario.id} className="rounded-md bg-card p-3">
              <a className="font-medium text-primary-ink" href={`?scenario=${encodeURIComponent(scenario.id)}`}>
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

/**
 * Resolved from a `useEffect`, so it settles **after** React has committed the scenario tree.
 *
 * This is the page's one positive readiness fact. Everything else `markReady` waits for is an
 * *absence* - no `[data-scenario-loading]`, and previously nothing else - and an absence cannot
 * tell "finished" from "not started yet". See {@link markReady}.
 */
let committed = false;

/** Wraps the whole scenario tree purely to record {@link committed} on its first commit. */
function ScenarioMount({ children }: { children: ReactNode }) {
  useEffect(() => {
    committed = true;
  }, []);
  return children;
}

/**
 * Publish `data-scenario-ready`, the signal every e2e spec and every screenshot waits on.
 *
 * ## Why the first step is a *positive* one
 *
 * This used to open with two `requestAnimationFrame`s and then poll for the **absence** of
 * `[data-scenario-loading]`, and that is unsound: `root.render()` on a React 18 concurrent root
 * does not commit synchronously. It schedules through the Scheduler, which time-slices - render
 * for ~5 ms, re-post a `MessageChannel` task, repeat - while `requestAnimationFrame` keeps firing
 * once per frame regardless. On a machine slow enough that the first commit spans more than two
 * frames, both frames elapse against an **empty document**: the loading marker is not gone, it has
 * never existed, and `workbenchParts()` below reads `[data-workbench-part]` on the same empty
 * document and returns immediately for the same reason. The page then declared itself ready
 * before React had rendered anything at all.
 *
 * Measured, at 20x CPU throttling on this machine (`Emulation.setCPUThrottlingRate`), for
 * `workbench-shell`: `data-scenario-ready=true` was set at t=9246 ms with `document.body`
 * 323 characters long - the static `scenarios.html` shell - React's first commit landed at
 * t=10313 ms, and `window.__cadreWorkbench` at t=42301 ms. A 33-second lie. On a loaded CI runner
 * the same gap is milliseconds, so the spec's next statement usually wins the race and
 * occasionally does not; the loser fails as
 * `TypeError: Cannot read properties of undefined (reading 'openFile')`, blamed on whichever spec
 * drew the short straw (issue #56).
 *
 * So: await the commit first, and only then read the absences - which are now meaningful, because
 * the elements whose absence is being measured have had their chance to exist.
 *
 * That last step holds for a reason worth writing down, since it is what the ordering below rests
 * on: **every** `data-scenario-loading` marker in `registry.tsx` is rendered from its component's
 * *initial* state (`painted`, `ready`, `done`, `settled` all start `false`), and the two `Suspense`
 * fallbacks are markers themselves. So a marker cannot appear later than the commit that introduces
 * the component holding it, and the subtree behind a suspended boundary is covered by that
 * boundary's own fallback marker until it commits. There is no window in which the page looks
 * quiet because a marker has not been rendered yet.
 *
 * ## Why it ends on the workbench handle
 *
 * `WorkbenchBoot` publishes `window.__cadreWorkbench` and *then* drops its loading marker, so with
 * the commit waited for, the absence above already implies the handle. Waiting for it directly
 * anyway costs one frame in the healthy case and buys two things: the guarantee stops being a
 * chain of inferences about another module's ordering, and a boot that throws before publishing
 * (the marker is cleared in a `finally`) fails here, with a reason, instead of surfacing as a
 * `TypeError` in whichever spec touched the handle first.
 */
async function markReady(bootsWorkbench: boolean): Promise<void> {
  document.documentElement.removeAttribute("data-scenario-ready");
  document.documentElement.removeAttribute("data-scenario-error");
  step("react to commit the scenario tree");
  if (!(await bounded(() => committed))) return fail();
  // Raised from 240 with the views cutover: a workbench scenario waits for the
  // whole service graph to initialize, the parts to attach and a file to open,
  // which is comfortably more than the four seconds 240 frames allowed.
  step("a [data-scenario-loading] marker to clear");
  if (!(await bounded(markersCleared))) return fail();
  step("a workbench part to mount");
  if (!(await workbenchParts(bootsWorkbench))) return fail();
  step("the workbench handle to be published");
  if (!(await workbenchHandle(bootsWorkbench))) return fail();
  document.documentElement.removeAttribute("data-scenario-step");
  document.documentElement.setAttribute("data-scenario-ready", "true");
}

/**
 * Publish what the page is waiting for, *while* it waits.
 *
 * The frame budget can outlast a Playwright timeout - it is counted in frames, so on a machine slow
 * enough to need it, it is worth far more than 40 s of wall clock - and a spec that gives up first
 * gets "timed out waiting for the attribute", which says nothing. `e2e/_ready.ts` reads this on the
 * way out, so a timeout names the step that stalled just as `fail()` does.
 */
function step(waitingFor: string): void {
  document.documentElement.setAttribute("data-scenario-step", waitingFor);
}

/**
 * Frames the whole of `markReady` may spend waiting, **shared** by its four steps rather than
 * granted to each.
 *
 * Per-step budgets would add up: four waits of 2400 frames is ~160 s at 60 Hz, and a page that
 * stalls in the last of them would still be waiting long after Playwright had given up - so the
 * reason `fail()` exists to report would never be published. One budget also matches what is
 * actually being asked, which is not "was each step quick?" but "did the page get there at all?".
 *
 * Frames, not milliseconds, and deliberately: it is the same 2400 the settle loop has always used
 * (~40 s at 60 Hz), and it stretches with the machine, which is the property that keeps a loaded
 * CI runner from being called broken.
 */
let budget = 2400;

/** Poll `settled` once a frame until it holds or {@link budget} runs out. Returns whether it did. */
async function bounded(settled: () => boolean): Promise<boolean> {
  while (budget > 0) {
    if (settled()) return true;
    budget -= 1;
    await nextFrame();
  }
  return settled();
}

/**
 * Say why the page never became ready, rather than claiming it did.
 *
 * `data-scenario-ready` used to be set unconditionally once the budget ran out, which turned "this
 * page is broken" into "this page is fine, and then some later assertion is inexplicably wrong".
 * A distinct value plus a reason lets `e2e/_ready.ts` fail immediately, naming the step that
 * stalled; a spec still waiting on the literal `[data-scenario-ready=true]` times out as before,
 * which is loud rather than misleading.
 */
function fail(): void {
  const reason = `waited out the frame budget on ${document.documentElement.dataset.scenarioStep}`;
  console.error(`[cadre] the scenario page never became ready: it ${reason}`);
  document.documentElement.setAttribute("data-scenario-error", reason);
  document.documentElement.setAttribute("data-scenario-ready", "failed");
}

/**
 * Whether every loading marker is gone - and, while any remains, what it says it is waiting for.
 *
 * "A `[data-scenario-loading]` marker never cleared" names the symptom, not the cause: the markers
 * come from a dozen different components and why one is up is known only to the component holding
 * it. So a marker may carry its reason as the attribute's **value**
 * (`data-scenario-loading="the fence to tokenize"`, see `MarkdownDocumentBoot`), and this folds
 * whatever is present into the published step. Markers with no value, which is most of them,
 * contribute nothing and read exactly as before.
 *
 * Republished on every poll rather than only on expiry, for the reason {@link step} exists: the
 * frame budget can outlast the spec's own timeout, and in that case the page never reaches
 * {@link fail} to say anything. `e2e/_ready.ts` reads the step on its way out.
 */
function markersCleared(): boolean {
  const markers = [...document.querySelectorAll<HTMLElement>("[data-scenario-loading]")];
  if (markers.length === 0) return true;
  const reasons = markers
    .map((node) => node.dataset.scenarioLoading)
    .filter((value): value is string => value !== undefined && value !== "");
  const detail = reasons.length === 0 ? "" : `, still waiting for ${reasons.join("; ")}`;
  step(`a [data-scenario-loading] marker to clear${detail}`);
  return false;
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
 * (a bare component, the index page) skips it entirely. Sound only because `markReady` has already
 * waited for the first commit - read against an uncommitted document this test answers "no parts
 * here" for every scenario alike.
 */
async function workbenchParts(bootsWorkbench: boolean): Promise<boolean> {
  if (!document.querySelector("[data-workbench-part]")) return true;
  // A scenario that deliberately does not start the workbench (`startsWorkbench: false`) has no part
  // coming, and waiting for one would spend the entire 2400-frame budget proving it. The empty boxes
  // *are* the subject there.
  //
  // The entry's own decision, not `isWorkbenchStarted()`: that flag is a sample of a start which is
  // set when `initialize()` is *reached* and retracted if it fails, so reading it here answered "no
  // workbench coming" both for a start still on its way and for one that broke - and in the second
  // case the page went ready over two empty boxes and blamed the assertions that followed.
  if (!bootsWorkbench) return true;
  const attached = await bounded(() =>
    [...document.querySelectorAll("[data-workbench-part]")].every((slot) => slot.querySelector(".part")),
  );
  // One more frame so the part has laid out at its real size, not at zero.
  await nextFrame();
  await nextFrame();
  return attached;
}

/**
 * The handle `e2e/workbench.spec.ts` and `e2e/rollback.spec.ts` drive the workbench through.
 *
 * Only `WorkbenchBoot` publishes it, and only some scenarios render one - hence the marker it puts
 * in the DOM, rather than a guess from "this scenario has parts", which every shell scenario would
 * satisfy and none but these would ever fulfil.
 *
 * `bootsWorkbench` comes from the entry's own decision below (`startsWorkbench !== false`), not
 * from `isWorkbenchStarted()`: that flag is a *sample* of a start this page kicked off but has not
 * necessarily reached `initialize()` for, so reading it here could answer "no workbench coming" for
 * a scenario whose workbench is merely slow - the same class of mistake this whole function exists
 * to stop.
 *
 * The marker test is a *sample*, so it is only sound where it sits: after the first commit and
 * after the loading markers have cleared. `workbenchScenario` renders `<WorkbenchBoot>`
 * unconditionally and outside the `Suspense` boundary around `App`, so a committed page either has
 * the marker or is never going to grow one. Making it conditional, or moving it behind a boundary,
 * would put this back to guessing - so don't.
 */
async function workbenchHandle(bootsWorkbench: boolean): Promise<boolean> {
  if (!bootsWorkbench) return true;
  if (!document.querySelector("[data-workbench-boot]")) return true;
  return bounded(() => window.__cadreWorkbench !== undefined);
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
/*
  **The plugin host runtime is cleared before a scenario renders.** A scenario installs its own (the
  studio fixture, the data fixture), and the harness has no teardown between scenarios — so a
  runtime left over from an earlier render in the same page would carry its closures over this one's
  store. One scenario per page load makes that rare rather than impossible: a capture run and an e2e
  spec both re-render, and `installPluginDataFixture` restores *absence* rather than a fallback for
  exactly this reason.
*/
resetPluginHostRuntime();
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

root.render(<ScenarioMount>{element}<ContentContextMenu /></ScenarioMount>);
// The entry's own answer, captured here rather than sampled later: see `workbenchHandle`.
void markReady(scenario?.startsWorkbench !== false);
/*
  Resolved exactly as `src/main.tsx` resolves it, and for the same reason a plugin pane must never
  build a frame before this settles: the loader document is fetched from the dev server's
  `/plugin-frames/` -- matching the app's own behaviour -- unless a test forces the answer first
  through `window.__cadreWorkbench!.setPluginFrameLoader(...)`.
*/
void resolvePluginFrameLoader();
/*
  The scenario harness has no daemon to ask for a package's frame document or icon, so the dev
  server's copy of each built package stands in: `vite.config.ts` (`cadre-plugin-frames`) serves
  `plugins/<dir>/dist/<path>` at `/plugin-frames/<pluginId>/<path>`. The app installs the
  engine-backed source instead (`plugins/hostInstall.ts`); the machine id is meaningless here.
*/
setPluginAssetSource({
  async read(_machineId, pluginId, path) {
    // The panel fixture is a package the *client* owns -- a manifest and two documents beside this
    // file -- because `plugins/` is a submodule and the panel kinds' host half is what these
    // scenarios exercise. Everything else comes off the dev server's copy of a built package.
    const fixture = pluginId === PANEL_FIXTURE_PLUGIN_ID ? PANEL_FIXTURE_FRAMES[path] : undefined;
    if (fixture !== undefined) return new TextEncoder().encode(fixture);
    const response = await fetch(`/plugin-frames/${pluginId}/${path}`);
    if (!response.ok) throw new Error(`plugin asset ${pluginId}/${path}: ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  },
});
