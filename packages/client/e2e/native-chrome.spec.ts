import { expect, test } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { gotoScenario } from "./_ready";

/**
 * The half of theming the cascade cannot reach, measured in a real browser.
 *
 * Every other colour in this app is a custom property, and a custom property only ever paints what
 * one of *our* rules paints with it. Four things on the page are painted by the user agent instead
 * and read `color-scheme` and nothing else: a native `<select>`'s option popup, the caret and arrow
 * inside the closed control, form-control internals, and every scrollbar outside
 * `.scrollbar-monaco`. Nothing set `color-scheme`, so a dark palette opened a **white** option list
 * on all eleven of the app's native selects.
 *
 * This has to be a browser test, and it is worth saying why each cheaper check does not cover it:
 *
 * - `theme/apply.test.ts` asserts the property is written. jsdom computes no styles and paints no
 *   popups, so it cannot tell the difference between "written to the root" and "in effect".
 * - `src/styles.test.ts` proves a rule reached the compiled CSS. Same gap as `palette-alpha.spec.ts`
 *   documents: a declaration in the stylesheet says nothing about whether the engine resolved it.
 * - A **screenshot could not see this at all** while the list was the platform's: an OS-level popup
 *   window is outside the page's own surface and never appears in a capture, white or dark. That is
 *   what let the defect survive as long as it did, and it is why the assertions below read
 *   `getComputedStyle` rather than compare pixels. `appearance: base-select` changes that for the
 *   engines that support it - the picker becomes in-page DOM - but the fallback path is still
 *   invisible, so computed style stays the assertion that covers both.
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
 * The popup's own colours, which `color-scheme` alone does not supply.
 *
 * `color-scheme: dark` buys the *system* dark list - grey on grey - not the palette's. Chromium on
 * Windows paints the option list from the author's `background-color`/`color` when they are set, so
 * `styles.css`'s `select option` rule is what puts the app's raised surface on it. Asserted on an
 * `<option>` rather than on the `<select>`, because the eleven call sites deliberately disagree about
 * the closed control's fill and only the popup is shared.
 */
test("options carry the palette's raised surface, not the system's", async ({ page }) => {
  await gotoInMode(page, "machine-permissions", "dark");

  const option = page.locator("select option").first();
  await expect(option).toHaveCount(1);

  const paint = await option.evaluate((element) => {
    const style = getComputedStyle(element);
    const root = getComputedStyle(document.documentElement);
    // The token as the *runtime* resolved it. Not `styles.css`'s literal: that one covers first
    // paint only, and `resolveRaisedSurface` computes the real surface from the loaded theme - the
    // two are close and not equal, so pinning the literal here would pin the wrong number.
    const probe = document.createElement("span");
    probe.style.color = root.getPropertyValue("--popover").trim();
    document.body.appendChild(probe);
    const popover = getComputedStyle(probe).color;
    probe.remove();
    return { background: style.backgroundColor, color: style.color, popover };
  });

  // Equal to the raised surface, and - the half that makes this falsifiable - *not* the user
  // agent's own default. Delete the `select option` rule and the option falls back to the system
  // list colour, which is neither `--popover` nor transparent.
  expect(paint.background).toBe(paint.popover);
  expect(paint.background).not.toBe("rgba(0, 0, 0, 0)");
  expect(paint.color).toBe("rgb(237, 237, 243)");
});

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

/**
 * The highlight, which is the one part of the list `color-scheme` and `--popover` never reached.
 *
 * Hovered and selected rows were painted by the platform in the system accent - the blue that
 * showed through the palette however the options themselves were coloured. `appearance:
 * base-select` is what removes it, by replacing the platform popup with real DOM, so the check that
 * matters is whether the picker is in-page at all: if it is, `:hover` and `:checked` are ordinary
 * selectors and the blue has nowhere to come from.
 *
 * Falsifiable in one edit: drop `appearance: base-select` from `styles.css` and the option stops
 * being a visible box, because the list goes back to being an OS window.
 */
test("the option list is in-page DOM, so the platform never paints the highlight", async ({
  page,
}) => {
  await gotoInMode(page, "machine-permissions", "dark");

  const select = page.locator("select").first();
  await select.scrollIntoViewIfNeeded();
  await select.click();

  const options = select.locator("option");
  // A native popup's options report no box at all - `isVisible` is false and `boundingBox` is null.
  await expect(options.first()).toBeVisible();
  expect(await options.first().boundingBox()).not.toBeNull();

  const paint = await page.evaluate(() => {
    const resolve = (value: string): string => {
      const probe = document.createElement("span");
      probe.style.color = value;
      document.body.appendChild(probe);
      const out = getComputedStyle(probe).color;
      probe.remove();
      return out;
    };
    const root = getComputedStyle(document.documentElement);
    const checked = document.querySelector<HTMLOptionElement>("select option:checked");
    const resting = document.querySelector<HTMLOptionElement>("select option:not(:checked)");
    return {
      checked: getComputedStyle(checked!).backgroundColor,
      resting: getComputedStyle(resting!).backgroundColor,
      popover: resolve(root.getPropertyValue("--popover").trim()),
      accent: resolve(root.getPropertyValue("--accent").trim()),
    };
  });

  // Both rows wear one of *our* two tokens, which is the whole claim: nothing here is the system
  // accent. The selected row is the app's `--accent` rather than the resting surface because the
  // picker opens with it focused - the same lift `dropdown-menu.tsx` gives a focused item, and the
  // reason `option:focus` is in the rule alongside `option:hover`.
  expect(paint.checked).toBe(paint.accent);
  expect(paint.resting).toBe(paint.popover);
});

/**
 * Hover, which is what the highlight is replaced *with*.
 *
 * `--accent` rather than a colour invented here: `dropdown-menu.tsx` and the Radix `ui/select.tsx`
 * both highlight with it, so a native select now reads like every other menu in the app. Asserted
 * as "differs from the resting row" rather than against a literal, because the wash is translucent
 * and composites against whatever `--popover` resolved to for the loaded theme.
 */
test("a hovered option lifts off the resting surface", async ({ page }) => {
  await gotoInMode(page, "machine-permissions", "dark");

  const select = page.locator("select").first();
  await select.scrollIntoViewIfNeeded();
  await select.click();

  const options = select.locator("option");
  const resting = await options.nth(0).evaluate((el) => getComputedStyle(el).backgroundColor);
  await options.nth(0).hover();
  const hovered = await options.nth(0).evaluate((el) => getComputedStyle(el).backgroundColor);

  expect(hovered).not.toBe(resting);
});
