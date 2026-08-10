import { mkdirSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * The palette's translucent states, measured in a real browser.
 *
 * `src/styles.test.ts` proves the rules exist in the compiled CSS. That is necessary and not
 * sufficient: `color-mix(in srgb, var(--accent) 60%, transparent)` reaching the stylesheet says
 * nothing about whether the engine *resolves* it, and an engine that does not would drop the
 * declaration and leave exactly the invisible state this repo just spent a fix removing. So these
 * read `getComputedStyle`: a resolved colour with the alpha we asked for, differing from the surface
 * it is painted on.
 *
 * Both modes, because the whole class of defect is mode-dependent. A 10% wash of a destructive red
 * that is illegible on a dark card can look perfectly fine on a light one, and vice versa.
 *
 * They also write the screenshots for these states, which is the other half of the evidence: only a
 * picture shows that "visible" means visible *enough*.
 */

test.beforeAll(() => {
  mkdirSync("screenshots", { recursive: true });
});

const MODES = ["light", "dark"] as const;

async function gotoScenarioInMode(page: Page, id: string, mode: (typeof MODES)[number]): Promise<void> {
  await page.goto(`/scenarios.html?scenario=${encodeURIComponent(id)}&mode=${mode}`);
  await page.waitForSelector("html[data-scenario-ready=true]");
}

interface Paint {
  /** The computed `background-color`, resolved - so `color-mix()` has already been evaluated. */
  background: string;
  /** Its alpha, 0..1. A dropped declaration reads 0 here, which is the defect. */
  alpha: number;
  /** The computed `border-*-color`, for the destructive borders. */
  borderTop: string;
}

async function paintOf(locator: Locator): Promise<Paint> {
  return locator.evaluate((element) => {
    const style = getComputedStyle(element);
    const parts = (style.backgroundColor.match(/[\d.]+/g) ?? []).map(Number);
    return {
      background: style.backgroundColor,
      // `rgb(a b c)` is opaque; only the four-component form carries an alpha.
      alpha: parts.length > 3 ? parts[3]! : 1,
      borderTop: style.borderTopColor,
    };
  });
}

/**
 * The colour actually **behind** an element: the first painted ancestor, composited with the
 * element's own wash, as sRGB bytes.
 *
 * This is the assertion that matters and the one that is easy to get wrong. The first version of
 * this file compared a hovered row against `document.body`'s background and passed - while the row
 * was pixel-for-pixel identical to the sidebar it sits on, because `theme/resolve.ts` gives
 * `--accent` and `--card` the same value and the wash was of `--accent`. A test that measures a
 * wash against the wrong surface certifies an invisible state, which is precisely the failure this
 * whole change exists to end. Only the screenshot caught it.
 */
async function washOverSurface(
  locator: Locator,
): Promise<{ surface: number[]; blended: number[]; delta: number; contrast: number }> {
  return locator.evaluate((element) => {
    /**
     * A computed colour as `[r, g, b, a]` in bytes.
     *
     * Chromium serialises a resolved `color-mix` as `color(srgb r g b / a)` with **0..1** channels
     * and an ordinary colour as `rgb(r g b)` / `rgba(r g b a)` in bytes. Anything else - a
     * `color(display-p3 ...)`, an `oklch(...)` that stayed in its own space - would be *silently
     * misread* by a naive scaler, and a wrong number here means this file certifies an invisible
     * state. So an unrecognised notation throws instead.
     */
    const bytes = (value: string): number[] => {
      const parts = (value.match(/[\d.]+/g) ?? []).map(Number);
      if (/^rgba?\(/.test(value)) {
        return [parts[0]!, parts[1]!, parts[2]!, parts.length > 3 ? parts[3]! : 1];
      }
      if (/^color\(srgb\b/.test(value)) {
        return [parts[0]! * 255, parts[1]! * 255, parts[2]! * 255, parts.length > 3 ? parts[3]! : 1];
      }
      throw new Error(`cannot measure computed colour ${value}`);
    };
    /**
     * The opaque colour actually behind the element, compositing **through** translucent ancestors.
     *
     * Stopping at the first painted ancestor is wrong if that ancestor is itself a wash: a 10% tint
     * over a 10% tint over a card is not a 10% tint over the card. Nothing in the app does that
     * today, which is exactly why it would go unnoticed the day something does.
     */
    let surface = [255, 255, 255, 1];
    const over = (top: number[], bottom: number[]): number[] => {
      const a = top[3]!;
      return [...[0, 1, 2].map((i) => top[i]! * a + bottom[i]! * (1 - a)), 1];
    };
    const stack: number[][] = [];
    for (let node = element.parentElement; node; node = node.parentElement) {
      const background = getComputedStyle(node).backgroundColor;
      if (background === "rgba(0, 0, 0, 0)" || background === "transparent") continue;
      const layer = bytes(background);
      stack.push(layer);
      if (layer[3]! >= 1) break;
    }
    // Bottom-most first: the deepest opaque layer is the base, each shallower wash paints over it.
    for (const layer of stack.reverse()) surface = over(layer, surface);
    const wash = bytes(getComputedStyle(element).backgroundColor);
    const blended = over(wash, surface);
    const luminance = (rgb: number[]) => {
      const [r, g, b] = rgb.map((value) => {
        const c = Math.min(Math.max(value, 0), 255) / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const [high, low] = [luminance(blended), luminance(surface)].sort((x, y) => y - x) as [number, number];
    return {
      surface: surface.slice(0, 3),
      blended,
      // Largest per-channel difference in bytes. Zero means the state is invisible however
      // impressive the declaration behind it looks.
      delta: Math.max(...[0, 1, 2].map((i) => Math.abs(blended[i]! - surface[i]!))),
      contrast: (high + 0.05) / (low + 0.05),
    };
  });
}

/**
 * The separation a fill needs from the list behind it, copied from `workbench/theme.ts`'s
 * `MIN_SELECTION_CONTRAST` - deliberately the same number, so a chat row and an Explorer row are
 * held to one standard. It is a separation threshold, not a legibility one: 4.5:1 between a selected
 * row and its list would be a slab of colour nothing like VS Code's own tree.
 */
const MIN_SELECTION_CONTRAST = 1.2;

/** Bytes of per-channel change below which a tint is banding rather than a state. */
const MIN_VISIBLE_DELTA = 4;

/**
 * The separation a **hover fill** needs, copied from `theme/contrast.ts`'s `MIN_ACCENT_CONTRAST`.
 *
 * Lower than the selection floor above on purpose: 1.1 is what VS Code's own `list.hoverBackground`
 * measures against its own sidebar in both modes, i.e. the faintest hover a shipped editor draws.
 * The states below - a ghost button, an outline button, a dropdown row, the settings nav - are the
 * ones `--accent` used to make **pixel-identical** to the surface behind them, because
 * `theme/resolve.ts` gave `--accent` the same value as `--card` and `--popover`.
 */
const MIN_ACCENT_CONTRAST = 1.1;

/**
 * A palette token as the browser itself resolves it, by painting it on a throwaway probe.
 *
 * Comparing against the *token text* is the trap `a destructive border resolves rather than falling
 * back` documents: `--accent` is authored `#17171c14` and computes to `rgba(23, 23, 28, 0.078)`, so a
 * string comparison against the authored value never matches and asserts nothing. Painting it makes
 * the comparison a comparison of colours - and it is also how these tests know a transition has
 * *settled* rather than guessing at a tolerance.
 */
async function resolvedToken(page: Page, token: string): Promise<string> {
  return page.evaluate((name) => {
    const probe = document.createElement("span");
    probe.style.backgroundColor = `var(${name})`;
    document.body.appendChild(probe);
    const value = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return value;
  }, token);
}

/**
 * Hover `locator` and wait for `transition-colors` to land exactly on `--accent`.
 *
 * Every one of these controls carries `transition-colors`, so a measurement taken on the first frame
 * reads an interpolated colour - and Chromium may serialise an in-flight one as `oklab(...)`, which
 * `washOverSurface`'s reader deliberately refuses. Polling for the settled value both fixes the race
 * and proves the fill really is the token rather than something that merely looks similar.
 */
async function hoverToAccent(page: Page, locator: Locator): Promise<void> {
  const accent = await resolvedToken(page, "--accent");
  await locator.hover();
  await expect.poll(async () => (await paintOf(locator)).background, { timeout: 5_000 }).toBe(accent);
}

for (const mode of MODES) {
  test(`a hovered chat row separates from the sidebar behind it (${mode})`, async ({ page }) => {
    await gotoScenarioInMode(page, "sidebar-default", mode);
    const rows = page.locator("li:has(button[aria-label^='open session'])");
    await expect(rows.first()).toBeVisible();

    // The **active** row is marked at rest, and that marking was invisible too: it was `bg-accent`,
    // which is the same value as the sidebar it sits on. Asserted here rather than in its own test
    // because it is the other half of one `className` - and because if it were still invisible, the
    // row picked for the hover measurement below would be indistinguishable from it.
    const active = rows.filter({ has: page.locator("button[aria-current=true], button[aria-pressed=true]") });
    const activeRow = (await active.count()) > 0 ? active.first() : rows.first();
    const marked = await washOverSurface(activeRow);
    expect(marked.delta, `active row blended to ${marked.blended} on ${marked.surface}`).toBeGreaterThanOrEqual(
      MIN_VISIBLE_DELTA,
    );
    expect(marked.contrast).toBeGreaterThanOrEqual(MIN_SELECTION_CONTRAST);

    // A row that is *not* the active one, or the hover wash would be measured on top of the
    // selection wash and the two would be impossible to tell apart.
    const count = await rows.count();
    let row: Locator | undefined;
    for (let index = 0; index < count; index += 1) {
      if ((await paintOf(rows.nth(index))).alpha === 0) {
        row = rows.nth(index);
        break;
      }
    }
    expect(row, "every chat row was already painted; none left to hover").toBeDefined();

    const before = await paintOf(row!);
    expect(before.alpha, "an unhovered, unselected row should paint nothing").toBe(0);

    await row!.hover();
    const after = await paintOf(row!);
    // 0.08: a resolved `color-mix` keeps the alpha rather than flattening it, and this is the alpha
    // `workbench/theme.ts` calibrated for a list hover.
    expect(after.alpha).toBeCloseTo(0.08, 3);

    // The assertion that matters. It is not enough for the declaration to exist - the wash has to
    // separate from the surface it is painted on, and the first version of this test compared
    // against `document.body` instead and so passed while the row was pixel-identical to the
    // sidebar. See `washOverSurface`.
    const wash = await washOverSurface(row!);
    expect(wash.delta, `hover blended to ${wash.blended} on ${wash.surface}`).toBeGreaterThanOrEqual(
      MIN_VISIBLE_DELTA,
    );
    // **Hover is not held to `MIN_SELECTION_CONTRAST`**, and that is not a concession: an 8% wash
    // lands at 1.17 (light) / 1.21 (dark), and `workbench/theme.ts` checks its floor against the
    // *middle* level for exactly this reason - "hover is allowed to stay subtler, exactly as VS
    // Code's own is". Holding hover to the selection floor here would make a pointer-over row as
    // loud as a selected one, and would also contradict the trees in the same window.
    expect(wash.contrast, "a hover wash should be subtler than a selection").toBeLessThan(marked.contrast);

    await page.screenshot({ path: `screenshots/palette-hover-chat-row-${mode}.png` });
    await row!.screenshot({ path: `screenshots/palette-hover-chat-row-${mode}-crop.png` });
    await activeRow.screenshot({ path: `screenshots/palette-active-chat-row-${mode}-crop.png` });

    /**
     * Hovering the **active** row must not make it fainter.
     *
     * `ChatList` applies the hover wash only when the row is not active, and this is why. Both
     * classes set `background-color`, the `hover:` variant sorts later in the utilities layer, and
     * the hover alpha is *smaller* than the selection alpha - so writing both unconditionally, which
     * is the obvious thing to write, makes the open session dim under the pointer. Every other
     * assertion in this file passes with that bug present.
     */
    await activeRow.hover();
    const hoveredActive = await washOverSurface(activeRow);
    expect(
      hoveredActive.contrast,
      `active row at rest ${marked.blended} -> hovered ${hoveredActive.blended}`,
    ).toBeGreaterThanOrEqual(marked.contrast);
  });

  test(`a hovered primary button changes colour (${mode})`, async ({ page }) => {
    await gotoScenarioInMode(page, "focus-ring-normal", mode);
    const button = page.getByRole("button", { name: "Primary", exact: true });
    await expect(button).toBeVisible();

    const before = await paintOf(button);
    expect(before.alpha, "the primary fill itself is opaque").toBe(1);
    const rest = await washOverSurface(button);
    await button.screenshot({ path: `screenshots/palette-hover-primary-${mode}-rest.png` });

    await button.hover();
    /**
     * Wait for the transition to *finish*, by notation rather than by value.
     *
     * `buttonVariants` puts `transition-colors` on every button, and Chromium interpolates colours
     * in oklab - so mid-transition `backgroundColor` reads `oklab(0.593 0.0004 -0.221 / 0.900697)`.
     * That was measured here: an earlier version of this test polled on the *alpha* rounded to two
     * places, which 0.900697 satisfies while the animation is still running, and then handed an
     * `oklab()` string to a reader that only understands sRGB. The settled value is the specified
     * one, `color-mix(in srgb, ...)`, which Chromium serialises as `color(srgb ...)`; that notation
     * change is the signal that the transition is over.
     *
     * `hover:bg-primary/90` is 90% of the accent over whatever is behind the button - a visible
     * step, and previously no step at all.
     */
    await expect
      .poll(async () => (await paintOf(button)).background, { timeout: 5_000 })
      .toMatch(/^color\(srgb\b/);

    expect((await paintOf(button)).alpha).toBeCloseTo(0.9, 3);

    // A hover on an already-filled control is measured against its *resting* colour, not against the
    // page: the question is whether the pointer changed anything a person can see.
    const hovered = await washOverSurface(button);
    const delta = Math.max(...[0, 1, 2].map((i) => Math.abs(hovered.blended[i]! - rest.blended[i]!)));
    expect(delta, `rest ${rest.blended} -> hover ${hovered.blended}`).toBeGreaterThanOrEqual(MIN_VISIBLE_DELTA);

    await page.screenshot({ path: `screenshots/palette-hover-primary-${mode}.png` });
    await button.screenshot({ path: `screenshots/palette-hover-primary-${mode}-hover.png` });
  });

  /**
   * The four states `--accent` used to erase, measured where they are painted.
   *
   * These are not the same defect as the dead alpha modifiers above. The modifiers are fixed and
   * these were *still* invisible, because the token itself had collapsed: `theme/resolve.ts` gave
   * `--accent` the same `p.surface` value as `--card` and `--popover`, so `hover:bg-accent` on a card
   * was the card - a contrast ratio of exactly 1.000 in all six built-in theme/mode pairs. A ghost
   * button has no other affordance at all, so this was not "a subtle hover": it was a control with no
   * response to the pointer whatsoever.
   *
   * Each measures the composited fill against the surface behind it, because that is the only
   * question that distinguishes a working state from this bug. `theme/contrast.ts` derives the token;
   * `theme/contrast.test.ts` proves the derivation; these prove the browser paints it.
   */
  test(`a hovered ghost button appears at all (${mode})`, async ({ page }) => {
    await gotoScenarioInMode(page, "focus-ring-normal", mode);
    const button = page.getByRole("button", { name: "Ghost", exact: true });
    await expect(button).toBeVisible();

    // A ghost button's *entire* resting appearance is its label. If the hover is invisible the
    // control never acknowledges the pointer, which is why this is the worst of the four.
    expect((await paintOf(button)).alpha, "a ghost button paints nothing at rest").toBe(0);

    await hoverToAccent(page, button);
    // 0.078 is 20/255: `theme/contrast.ts` emits the wash at the byte-rounded 0.08 that
    // `workbench/theme.ts` calibrated for a list hover, so this pins the two together end to end.
    expect((await paintOf(button)).alpha).toBeCloseTo(0.08, 2);

    const wash = await washOverSurface(button);
    expect(wash.delta, `hover blended to ${wash.blended} on ${wash.surface}`).toBeGreaterThanOrEqual(
      MIN_VISIBLE_DELTA,
    );
    expect(wash.contrast, `hover blended to ${wash.blended} on ${wash.surface}`).toBeGreaterThanOrEqual(
      MIN_ACCENT_CONTRAST,
    );

    await page.screenshot({ path: `screenshots/accent-hover-ghost-${mode}.png` });
  });

  test(`a hovered outline button changes more than its border (${mode})`, async ({ page }) => {
    await gotoScenarioInMode(page, "focus-ring-normal", mode);
    const button = page.getByRole("button", { name: "Outline", exact: true });
    await expect(button).toBeVisible();

    // `bg-background` at rest, so - unlike the ghost - this one has an opaque fill, and the hover
    // *replaces* it with a wash over whatever is behind the button. Both the separation from that
    // surface and the step away from the resting fill are asserted: the second is what a person
    // actually perceives when the pointer arrives.
    const rest = await washOverSurface(button);
    expect((await paintOf(button)).alpha, "an outline button has an opaque fill at rest").toBe(1);

    await hoverToAccent(page, button);
    const wash = await washOverSurface(button);
    expect(wash.contrast, `hover blended to ${wash.blended} on ${wash.surface}`).toBeGreaterThanOrEqual(
      MIN_ACCENT_CONTRAST,
    );
    const step = Math.max(...[0, 1, 2].map((i) => Math.abs(wash.blended[i]! - rest.blended[i]!)));
    expect(step, `rest ${rest.blended} -> hover ${wash.blended}`).toBeGreaterThanOrEqual(MIN_VISIBLE_DELTA);

    await page.screenshot({ path: `screenshots/accent-hover-outline-${mode}.png` });
  });

  test(`a highlighted dropdown row separates from the menu (${mode})`, async ({ page }) => {
    // A menu with several rows, so the crop shows the highlighted one *against its neighbours*
    // rather than alone - which is the only way a picture can distinguish "the row is tinted" from
    // "the whole menu is that colour", the exact confusion this token used to cause.
    await gotoScenarioInMode(page, "sidebar-project-menu", mode);
    const item = page.getByRole("menuitem", { name: "select project api" });
    await expect(item).toBeVisible();
    expect((await paintOf(item)).alpha, "an unhighlighted menu row paints nothing").toBe(0);

    /**
     * The menu row is the case that had a *partial* mitigation: `components/ui/focus.ts` gave these
     * rows `FOCUS_RING_INSET` precisely because `focus:bg-accent` - the shadcn default - was
     * invisible on a CADRE palette. The ring made the keyboard position visible; it did nothing for
     * the pointer, which does not draw a focus ring. So the fill had to come back, and this is it.
     */
    await hoverToAccent(page, item);
    const wash = await washOverSurface(item);
    expect(wash.delta, `row blended to ${wash.blended} on ${wash.surface}`).toBeGreaterThanOrEqual(
      MIN_VISIBLE_DELTA,
    );
    expect(wash.contrast, `row blended to ${wash.blended} on ${wash.surface}`).toBeGreaterThanOrEqual(
      MIN_ACCENT_CONTRAST,
    );

    // The menu, not the page: a crop is the only way to see that the highlighted row differs from
    // the rows around it rather than merely from `document.body`.
    await page.getByRole("menu").screenshot({ path: `screenshots/accent-hover-dropdown-${mode}.png` });
  });

  test(`the settings nav marks the open section and the row under the pointer (${mode})`, async ({ page }) => {
    await gotoScenarioInMode(page, "settings-appearance", mode);
    const nav = page.getByRole("navigation", { name: "settings sections" });
    await expect(nav).toBeVisible();

    // `bg-accent` at rest for the open section - a *selection*, not a hover, expressed with the same
    // token. With the token collapsed the nav had no current-section marking at all beyond its
    // slightly bolder label.
    const current = nav.locator("button[aria-current=page]");
    await expect(current).toHaveCount(1);
    const marked = await washOverSurface(current);
    expect(marked.delta, `open section blended to ${marked.blended} on ${marked.surface}`).toBeGreaterThanOrEqual(
      MIN_VISIBLE_DELTA,
    );
    expect(marked.contrast).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);

    const other = nav.getByRole("button", { name: "Connection" });
    expect((await paintOf(other)).alpha, "an unselected section paints nothing at rest").toBe(0);
    await hoverToAccent(page, other);
    const wash = await washOverSurface(other);
    expect(wash.contrast, `hovered section blended to ${wash.blended} on ${wash.surface}`).toBeGreaterThanOrEqual(
      MIN_ACCENT_CONTRAST,
    );

    await nav.screenshot({ path: `screenshots/accent-settings-nav-${mode}.png` });
  });

  test(`the focus ring is drawn on the same controls (${mode})`, async ({ page }) => {
    // Not a duplicate of `a11y.spec.ts`, which measures the ring under *hostile* palettes: this is
    // the shipped palette, and it exists so the ring can be seen in both modes beside the hover
    // states above - the four states that were invisible are all on this board or the next.
    await gotoScenarioInMode(page, "focus-ring-normal", mode);
    const button = page.getByRole("button", { name: "Primary", exact: true });
    await button.focus();
    const outline = await button.evaluate((element) => {
      const style = getComputedStyle(element);
      return { style: style.outlineStyle, width: style.outlineWidth, color: style.outlineColor };
    });
    expect(outline.style).toBe("solid");
    expect(outline.width).toBe("2px");
    expect(outline.color).not.toBe("rgba(0, 0, 0, 0)");

    await page.screenshot({ path: `screenshots/palette-focus-ring-${mode}.png` });
  });

  test(`a destructive badge has a background and a border (${mode})`, async ({ page }) => {
    await gotoScenarioInMode(page, "sidebar-project-unhealthy", mode);
    // `ProjectActions.ProjectHealthAction` - `bg-destructive/10`, the badge that had no background.
    const badge = page.locator("button[aria-label^='reconnect']").first();
    await expect(badge).toBeVisible();
    const paint = await paintOf(badge);
    expect(paint.alpha).toBeCloseTo(0.1, 2);

    // A tint, not a fill: the badge's *text* is `text-destructive` and carries the meaning, so this
    // is held to the visible-difference floor rather than to the selection-separation one. The
    // number this actually reaches is in the report; the floor only forbids "no tint at all".
    const wash = await washOverSurface(badge);
    expect(wash.delta, `badge blended to ${wash.blended} on ${wash.surface}`).toBeGreaterThanOrEqual(
      MIN_VISIBLE_DELTA,
    );

    await page.screenshot({ path: `screenshots/palette-destructive-badge-${mode}.png` });
    await badge.screenshot({ path: `screenshots/palette-destructive-badge-${mode}-crop.png` });
  });

  /**
   * The editor's selection, focused and unfocused, measured where VS Code paints it.
   *
   * `editor.inactiveSelectionBackground` was left out of `COLOR_MAP` on the belief that an unmapped
   * id falls back to VS Code's base palette. It does not: this id's default is the `ColorFunction`
   * `transparent(editorSelectionBackground, 0.5)`, resolved against our own
   * `workbench.colorCustomizations` - so the unfocused selection tracked `--accent` at half its
   * alpha and landed at 1.07-1.08 against the editor background, *below* the 1.1 floor taken from VS
   * Code's own `list.hoverBackground`. Clicking into the Explorer lost sight of the selection.
   *
   * `src/workbench/theme.test.ts` proves the derivation and its ordering for any palette. This is the
   * other half: the two states are read off the elements VS Code actually draws (`.selected-text` in
   * the view overlays), so a value the theme emits but the workbench ignores would fail here. And it
   * writes the two crops, because "quieter but still visible" is a claim only a picture can settle.
   */
  test(`the editor's unfocused selection is quieter than its focused one, and still there (${mode})`, async ({ page }) => {
    await gotoScenarioInMode(page, mode === "dark" ? "editor-theme-dark" : "editor-file", mode);
    const editor = page.locator(".monaco-editor").first();
    await expect(editor).toBeVisible();

    // Select the whole buffer from the keyboard rather than by dragging: a drag's end point depends
    // on the font metrics, and an empty selection paints no `.selected-text` at all - which would
    // make this test pass for the wrong reason.
    await page.locator(".monaco-editor .view-lines").click();
    await page.keyboard.press("ControlOrMeta+a");
    const selection = page.locator(".monaco-editor .view-overlays .selected-text").first();
    await expect(selection).toBeVisible();

    const focused = await washOverSurface(selection);
    await editor.screenshot({ path: `screenshots/editor-selection-focused-${mode}.png` });

    /**
     * Move focus *out of the editor part*, which is what makes the selection inactive.
     *
     * The Explorer tree, because it is the neighbour a reader actually clicks into and because it
     * takes DOM focus for real - `page.keyboard`-driven blur or a click on a non-focusable div
     * leaves VS Code's `editorFocus` context key set and the selection stays active, which would
     * silently measure the same state twice.
     */
    await page.locator(".explorer-folders-view .monaco-list-row").first().click();
    await expect(page.locator(".monaco-editor.focused")).toHaveCount(0);
    await expect(selection).toBeVisible();
    const unfocused = await washOverSurface(selection);
    await editor.screenshot({ path: `screenshots/editor-selection-unfocused-${mode}.png` });

    // Quieter, so the louder fill is what "this editor has the keyboard" means.
    expect(
      unfocused.contrast,
      `focused ${focused.blended} (${focused.contrast.toFixed(3)}) -> unfocused ${unfocused.blended} (${unfocused.contrast.toFixed(3)}) on ${unfocused.surface}`,
    ).toBeLessThan(focused.contrast);
    // ...and still a fill. This is the assertion the shipped value failed: half of an 8% wash reads
    // 1.07-1.08 here, under the floor VS Code's own faintest shipped fill sets.
    expect(
      unfocused.contrast,
      `unfocused selection blended to ${unfocused.blended} on ${unfocused.surface}`,
    ).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
    expect(unfocused.delta).toBeGreaterThanOrEqual(MIN_VISIBLE_DELTA);
  });

  test(`a destructive border resolves rather than falling back (${mode})`, async ({ page }) => {
    // `border-destructive/50` on `SendFailureNotice`. `styles.css` defaults *every* element's
    // border-color to `var(--border)`, so a dropped declaration here does not look like a bug - the
    // notice keeps a border, just the wrong one. That is why this compares against the token.
    await gotoScenarioInMode(page, "session-send-failed", mode);
    const notice = page.locator("[role=alert][aria-label='not sent']");
    await expect(notice).toBeVisible();
    const measured = await notice.evaluate((element) => {
      /**
       * The fallback colour is resolved **by the browser**, not compared as text.
       *
       * The first version of this read `--border` off the root and asserted the computed
       * `border-top-color` differed from it. `--border` is authored as `#26262f` and the computed
       * value is `rgb(38, 38, 47)`, so the two strings *never* matched and the assertion held no
       * matter what the border actually was. Painting the token onto a probe element makes the
       * comparison a comparison of colours.
       */
      const probe = document.createElement("span");
      probe.style.borderTopStyle = "solid";
      probe.style.borderTopColor = "var(--border)";
      element.appendChild(probe);
      const fallback = getComputedStyle(probe).borderTopColor;
      probe.remove();
      return { border: getComputedStyle(element).borderTopColor, fallback };
    });
    const parts = (measured.border.match(/[\d.]+/g) ?? []).map(Number);
    expect(parts.length, `border-top-color was ${measured.border}`).toBe(4);
    expect(parts[3]).toBeCloseTo(0.5, 2);
    expect(
      measured.border,
      `should not have fallen back to the --border token, which resolves to ${measured.fallback}`,
    ).not.toBe(measured.fallback);

    await page.screenshot({ path: `screenshots/palette-destructive-border-${mode}.png` });
  });
}
