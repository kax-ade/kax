import type { Page } from "@playwright/test";

export async function gotoScenario(page: Page, id: string): Promise<void> {
  await page.goto(`/scenarios.html?scenario=${encodeURIComponent(id)}`);
  await page.waitForSelector("html[data-scenario-ready=true]");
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
  await page.waitForSelector("html[data-scenario-ready=true]");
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
  await page.waitForSelector("html[data-scenario-ready=true]");
}

async function persistWorkbenchState(page: Page): Promise<void> {
  // `data-scenario-ready` says the scenario mounted, not that `WorkbenchBoot` has published the
  // handle - the workbench comes up asynchronously behind it, which is why `registry.tsx` polls for
  // `window.__cadreWorkbench` rather than assuming it. Without this wait the `!` below is a
  // coin flip on a slow machine, and it lands as
  //
  //   TypeError: Cannot read properties of undefined (reading 'flush')
  //     at persistWorkbenchState (e2e/_ready.ts)
  //
  // - a crash inside the helper, blamed on whichever restore test happened to draw the short
  // straw. Seen on a windows-latest CI runner; never here.
  await page.waitForFunction(() => window.__cadreWorkbench !== undefined);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await page.evaluate(() => window.__cadreWorkbench!.flush());
}
