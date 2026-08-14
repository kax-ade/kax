import { test, type Page } from "@playwright/test";

/** Overrides for the scenario pages that are not served from the dev server's origin. */
export interface ScenarioOptions {
  /** Origin to load from - the dist server (`csp`) or the packaged app (`packaged`). */
  base?: string;
  /** Extra query parameters, e.g. the palette suite's `mode`. */
  query?: Record<string, string>;
  /** Milliseconds to wait for the page to become ready. See {@link reportingTimeout} when omitted. */
  timeout?: number;
}

export async function gotoScenario(page: Page, id: string, options: ScenarioOptions = {}): Promise<void> {
  const url = new URL("/scenarios.html", options.base ?? "http://scenario.invalid");
  url.searchParams.set("scenario", id);
  for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);
  // Path-relative unless a base was given, so `playwright.config.ts`'s `baseURL` still chooses the
  // port - the placeholder origin above exists only to let `URL` do the escaping.
  await page.goto(options.base ? url.toString() : `${url.pathname}${url.search}`);
  await waitForScenarioReady(page, options.timeout);
}

/**
 * Wait for the scenario page to be **genuinely** up, and say so when it never gets there.
 *
 * `data-scenario-ready` is three-valued: absent while the page is still coming up, `true` once
 * React has committed, the parts have attached and - for a scenario that boots one - the workbench
 * handle has been published, and `failed` when one of those never happened (see
 * `src/scenarios/main.tsx`). Waiting for the *attribute* rather than for the literal value `true`
 * is what turns a page that is broken into an immediate, named failure instead of a timeout.
 *
 * Every navigation to a scenario goes through here, which is the point: the precondition cannot be
 * forgotten by a spec, because no spec states it. See issue #56.
 */
/**
 * Long enough for any healthy page, short enough that *this* wait is what expires.
 *
 * The page's own budget is 2400 frames - ~40 s at 60 Hz - and the spec's default budget is 30 s,
 * so on a page that never becomes ready Playwright kills the test first and the reporting below
 * never runs: the failure reads "Test timeout of 30000ms exceeded" and names nothing. Ending five
 * seconds early costs a passing test nothing (a healthy scenario is ready in about a second) and
 * buys the step that stalled, which is the whole point of publishing it.
 */
function reportingTimeout(): number | undefined {
  // 0 means "no timeout" in Playwright, and a test that has opted out of one has not asked to be
  // hurried along here either.
  const budget = test.info().timeout;
  return budget === 0 ? undefined : Math.max(1_000, budget - 5_000);
}

export async function waitForScenarioReady(page: Page, timeout = reportingTimeout()): Promise<void> {
  // One `waitForFunction` rather than "wait for the selector, then read the attribute": the two-step
  // form reads in whatever document exists by the time the read runs, so a navigation landing
  // between them reports the *next* page's state - or throws about a destroyed execution context.
  // `waitForFunction` re-evaluates in the new document instead, which is the behaviour wanted here.
  const handle = await page
    .waitForFunction(
      () => {
        const ready = document.documentElement.dataset.scenarioReady;
        return ready ? { ready, error: document.documentElement.dataset.scenarioError } : null;
      },
      undefined,
      timeout === undefined ? undefined : { timeout },
    )
    .catch(async (error: Error) => {
      // The page's budget is counted in frames, not milliseconds, so on a machine slow enough to
      // need it the budget can outlast this wait - and then the page never gets to say what
      // stalled. It publishes that continuously instead (`data-scenario-step`), so read it here.
      //
      // Only reachable while the page is still alive, i.e. when *this* wait times out before the
      // test does - which is what `reportingTimeout` above exists to guarantee. If the test
      // timeout fires first anyway (a spec that navigates late, or one that passes its own
      // `timeout`), Playwright has already torn the page down and the evaluate below fails; the
      // attribute is then still on the failure screenshot and in the trace, which is why it is
      // published rather than only computed at the end.
      const step = await page
        .evaluate(() => document.documentElement.dataset.scenarioStep)
        .catch(() => undefined);
      throw step ? new Error(`${error.message}\nthe scenario page was still waiting for ${step}`) : error;
    });
  // Non-null by construction: `waitForFunction` only resolves once the callback returns a truthy
  // value, and the callback returns `null` for every other state.
  const state = (await handle.jsonValue())!;
  if (state.ready !== "true") {
    throw new Error(`the scenario page never became ready: ${state.error ?? state.ready}`);
  }
}

/**
 * Reload the page without racing the write that makes a reload meaningful.
 *
 * The workbench parts only persist in response to
 * `IStorageService.onWillSaveState`, which `services.ts` triggers from
 * `pagehide`/`visibilitychange` - and those handlers **fire and forget**,
 * because a navigation is not a place to hold one up. So this dispatches the
 * real event (keeping that wiring under test) and then awaits the same flush, so
 * the IndexedDB write has landed before the navigation.
 *
 * Without the await these tests are a coin flip under load, and they fail as
 * "the tab did not restore" rather than as "the write did not finish" - which
 * sends you looking at the serializer instead of at the clock.
 */
export async function reloadWorkbench(page: Page): Promise<void> {
  await persistWorkbenchState(page);
  await page.reload();
  await waitForScenarioReady(page);
}

/**
 * Reload into a boot that **opens nothing**, so only the persisted layout can put
 * a tab on screen.
 *
 * `reloadWorkbench` is not enough for a restore assertion: the scenario re-opens
 * its fixture on the way up, so a tab the editor part dropped is recreated a
 * moment later and the test passes either way. `?restore` suppresses that (see
 * `WorkbenchBoot`), which is what makes "the layout restored" and "the scenario
 * opened it again" distinguishable. Same URL otherwise - the memento is keyed on
 * the workspace, and the workspace is the same page's.
 */
export async function reloadWorkbenchForRestore(page: Page): Promise<void> {
  const url = new URL(page.url());
  url.searchParams.set("restore", "1");
  await persistWorkbenchState(page);
  await page.goto(url.toString());
  await waitForScenarioReady(page);
}

async function persistWorkbenchState(page: Page): Promise<void> {
  // An assertion now rather than a wait: `data-scenario-ready=true` means the handle is published,
  // because `markReady` waits for it. It stays because it names the invariant at the one call site
  // that would otherwise crash *inside* this helper -
  //
  //   TypeError: Cannot read properties of undefined (reading 'flush')
  //     at persistWorkbenchState (e2e/_ready.ts)
  //
  // - blamed on whichever restore test drew the short straw. That is what a windows-latest runner
  // produced before the page's readiness signal was made honest.
  await page.waitForFunction(() => window.__cadreWorkbench !== undefined);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await page.evaluate(() => window.__cadreWorkbench!.flush());
}
