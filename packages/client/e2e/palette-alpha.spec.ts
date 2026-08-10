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
