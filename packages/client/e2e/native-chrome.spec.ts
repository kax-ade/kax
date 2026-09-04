import { expect, test } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { gotoScenario } from "./_ready";

/**
 * The half of theming the cascade cannot reach, measured in a real browser.
 *
 * Every other colour in this app is a custom property, and a custom property only ever paints what
 * one of *our* rules paints with it. What is left is painted by the user agent instead and reads
 * `color-scheme` and nothing else: the caret and the internals of a form control (the app still
 * ships native radios and checkboxes), autofill, and every scrollbar outside `.scrollbar-monaco`.
 * Nothing set `color-scheme`, so a dark palette drew **light** native chrome throughout.
 *
 * # The `<select>` half of this file is gone, and so is the defect it covered
 *
 * The reported bug was a white option popup on a dark palette, across what was then eleven native
 * `<select>`s. Three tests here measured the fix -- `select option` carrying `--popover`,
 * `appearance: base-select` making the picker in-page DOM, and `--accent` on the hovered row -- and
 * all three are **deleted rather than skipped**, because the app renders no native `<select>` any
 * more: every picker is `ui/select.tsx`, whose menu is ordinary DOM that our own rules paint. A
 * `page.locator("select")` now matches nothing, and a test that cannot fail is worse than no test.
 *
 * `color-scheme` still earns its own case for the controls listed above, which is why the rest of
 * this file stands.
 *
 * This has to be a browser test, and it is worth saying why each cheaper check does not cover it:
 *
 * - `theme/apply.test.ts` asserts the property is written. jsdom computes no styles, so it cannot
 *   tell the difference between "written to the root" and "in effect".
 * - `src/styles.test.ts` proves a rule reached the compiled CSS. Same gap as `palette-alpha.spec.ts`
 *   documents: a declaration in the stylesheet says nothing about whether the engine resolved it.
 * - A screenshot cannot see it: a caret and a scrollbar thumb are user-agent surfaces, which is why
 *   the assertions below read `getComputedStyle` rather than compare pixels.
 *
 * Both modes, because "light chrome on a dark palette" and "dark chrome on a light one" are the same
 * defect and only one of them was the reported one. `mode` is `registry.tsx`'s `modeOverride`.
 *
 * Its own file, small on purpose: CI shards `e2e/` by file. Nothing here is stored, so it stays
 * `fullyParallel`.
 */

const MODES = ["light", "dark"] as const;

async function gotoInMode(page: Page, id: string, mode: (typeof MODES)[number]): Promise<void> {
  await gotoScenario(page, id, { query: { mode } });
}

for (const mode of MODES) {
  test(`the user agent paints ${mode} native chrome in ${mode} mode`, async ({ page }) => {
    await gotoInMode(page, "machine-permissions", mode);

    // The resolved value, not the inline style: this is the one assertion that would still pass if
    // `applyTheme` wrote the property and a stylesheet rule then overrode it.
    const scheme = await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
    expect(scheme).toBe(mode);
  });
}

/**
 * The browser's own UI, told what colour the page is.
 *
 * Only consulted in browser mode - the Tauri shell paints its titlebar from the window decoration -
 * but `applyTheme` writes it unconditionally, so this pins that it tracks the resolved theme rather
 * than staying on `index.html`'s light literal.
 */
for (const mode of MODES) {
  test(`theme-color follows the ${mode} background`, async ({ page }) => {
    await gotoInMode(page, "machine-permissions", mode);

    const content = await page.evaluate(
      () => document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content,
    );
    expect(content).toBeDefined();

    // Against the page's *painted* background rather than a literal, which is the guideline's own
    // wording ("theme-color matches page background") and the only form that stays true across
    // themes: the scenario page does not always load the default palette, and `resolve.ts`'s answer
    // is not `styles.css`'s first-paint literal. Both sides are resolved through the same probe so
    // the theme's hex and the computed `rgb()` are comparable.
    const { meta, body } = await page.evaluate((value) => {
      const probe = document.createElement("span");
      probe.style.color = value!;
      document.body.appendChild(probe);
      const resolved = getComputedStyle(probe).color;
      probe.remove();
      return { meta: resolved, body: getComputedStyle(document.body).backgroundColor };
    }, content);
    expect(meta).toBe(body);
  });
}
