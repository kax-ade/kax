import { mkdirSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * A failed row is red only in its exit code, and every tool title is one sans font (#1064).
 *
 * Computed styles, not class names: what the owner saw was the colour and the font on screen.
 */

/** The computed colour and family a class resolves to here, through a probe element. */
async function probe(page: Page, className: string): Promise<{ color: string; font: string }> {
  return page.evaluate((cls) => {
    const el = document.createElement("span");
    el.className = cls;
    document.body.append(el);
    const style = getComputedStyle(el);
    const out = { color: style.color, font: style.fontFamily };
    el.remove();
    return out;
  }, className);
}

const style = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => ({ color: getComputedStyle(el).color, font: getComputedStyle(el).fontFamily }));

test("a failed row's command is the colour of a successful one; only its exit code is red", async ({ page }) => {
  await gotoScenario(page, "tool-rows");
  for (const name of ["PowerShell", "exec_command"]) {
    await page.locator(`[data-tool-call="${name}"] button[data-tool-toggle="true"]`).click();
  }
  await page.mouse.move(0, 0);
  const destructive = (await probe(page, "text-destructive")).color;
  const failedTarget = await style(page, '[data-tool-call="PowerShell"] [data-tool-target]');
  const okTarget = await style(page, '[data-tool-call="exec_command"] [data-tool-target]');
  const failedVerb = await style(page, '[data-tool-call="PowerShell"] [data-tool-activity]');
  const okVerb = await style(page, '[data-tool-call="exec_command"] [data-tool-activity]');
  const failedIcon = await style(page, '[data-tool-call="PowerShell"] [data-tool-activity-row] > svg');
  const okIcon = await style(page, '[data-tool-call="exec_command"] [data-tool-activity-row] > svg');
  expect(failedTarget.color).toBe(okTarget.color);
  expect(failedVerb.color).toBe(okVerb.color);
  expect(failedIcon.color).toBe(okIcon.color);
  expect(failedTarget.color).not.toBe(destructive);
  for (const name of ["PowerShell", "exec_command"]) {
    await page.locator(`[data-tool-call="${name}"] button[data-tool-toggle="false"]`).click();
  }
  await page.mouse.move(0, 0);
  // The exit code is red, on the line and in the footer.
  expect((await style(page, '[data-tool-call="PowerShell"] [data-tool-failed]')).color).toBe(destructive);
  expect((await style(page, '[data-tool-call="PowerShell"] [data-tool-exit]')).color).toBe(destructive);
  // And the output under a failure is the colour of any other output.
  expect((await style(page, '[data-tool-call="PowerShell"] [data-tool-output]')).color).toBe(
    (await style(page, '[data-tool-call="exec_command"] [data-tool-output]')).color,
  );
});

test("every tool title is the sans font, and the details are monospace", async ({ page }) => {
  await gotoScenario(page, "tool-rows");
  const sans = (await probe(page, "font-sans")).font;
  const mono = (await probe(page, "font-mono")).font;
  expect(sans).not.toBe(mono);
  const titles = await page
    .locator("[data-tool-call] button[data-tool-toggle], [data-tool-call] button[data-tool-toggle] *, [data-tool-run-grouped] > button, [data-tool-run-grouped] > button *")
    .evaluateAll((els) => els.map((el) => getComputedStyle(el).fontFamily));
  expect(titles.length).toBeGreaterThan(10);
  for (const family of titles) {
    expect(family).toBe(sans);
    expect(family).not.toMatch(/monospace/i);
  }
  // The details: the command block and the output.
  for (const selector of ['[data-tool-call="PowerShell"] [data-tool-card] .whitespace-pre-wrap', '[data-tool-call="exec_command"] [data-tool-output]']) {
    expect((await style(page, selector)).font).toBe(mono);
  }
});

/** The shots the owner asked for: a failed row, a successful row and a mixed group, both themes, en and zh-CN. */
for (const locale of ["en", "zh-CN"] as const) {
  for (const mode of ["light", "dark"] as const) {
    test(`captures the tool rows in ${locale}, ${mode}`, async ({ page }) => {
      mkdirSync("screenshots", { recursive: true });
      if (locale === "zh-CN") {
        await page.addInitScript(() => {
          localStorage.setItem("cadre.settings", JSON.stringify({ locale: "zh-CN" }));
          Object.defineProperty(navigator, "languages", { get: () => ["zh-CN", "zh"], configurable: true });
          Object.defineProperty(navigator, "language", { get: () => "zh-CN", configurable: true });
        });
      }
      await gotoScenario(page, "tool-rows", { query: { mode } });
      if (locale === "zh-CN") await page.waitForFunction(() => document.documentElement.lang === "zh-CN");
      // Frame the three rows: the long successful card folded shut, the mixed group open, and the
      // failed row at the top of the pane.
      await page.locator('[data-tool-call="exec_command"] button[data-tool-toggle="true"]').click();
      const group = page.locator('[data-tool-run-grouped] > button[data-tool-toggle="false"]');
      if ((await group.count()) > 0) await group.first().click();
      await page.locator('[data-tool-call="PowerShell"]').evaluate((el) => el.scrollIntoView({ block: "start" }));
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `screenshots/tool-rows-style-${locale}-${mode}.png` });
    });
  }
}
