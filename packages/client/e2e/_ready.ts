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
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await page.evaluate(() => window.__cadreWorkbench!.flush());
  await page.reload();
  await page.waitForSelector("html[data-scenario-ready=true]");
}
