import type { Page } from "@playwright/test";

export async function gotoScenario(page: Page, id: string): Promise<void> {
  await page.goto(`/scenarios.html?scenario=${encodeURIComponent(id)}`);
  await page.waitForSelector("html[data-scenario-ready=true]");
}

