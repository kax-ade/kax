import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * Accessibility properties that only a real browser can answer.
 *
 * Everything here reads a **computed** value - the resolved outline colour, `document.activeElement`,
 * a computed contrast ratio - rather than checking that a class name is present. A class name proves
 * a string reached an attribute; these tests are about whether a person can see and reach the thing.
 */

/** WCAG contrast between two computed `rgb(...)` strings. */
const CONTRAST = `(a, b) => {
  const parse = (value) => (value.match(/[\\d.]+/g) ?? []).slice(0, 3).map(Number);
  const luminance = (rgb) => {
    const [r, g, b] = rgb.map((v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [high, low] = [luminance(parse(a)), luminance(parse(b))].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}`;

interface FocusReport {
  tag: string;
  label: string | null;
  /** `"self"`, or the tag of the ancestor that drew the ring - see {@link tabAndMeasure}. */
  indicatedBy: string;
  outlineStyle: string;
  outlineWidth: string;
  outlineColor: string;
  background: string;
  contrast: number;
  /**
   * `box-shadow` of the enclosing `.cadre-composer-card`, or `null` when the control is not in one.
   * The composer's field is indicated by the card and not by an outline - see the loop below.
   */
  cardShadow: string | null;
}

/**
 * Tab to the next control and measure the ring it draws against the surface behind it.
 *
 * # Why this looks past `document.activeElement`
 *
 * A control may be indicated by its *container* rather than by itself. The composer is the case in
 * the product: the textarea's own box carries no `border-radius`, so a rectangle on it is visibly
 * square inside a `rounded-xl` card, and `composer-chrome.ts` indicates it on the card instead. A
 * check that only read the focused element would call that "no indicator" and fail for the wrong
 * reason.
 *
 * The composer's paperclip and Send still ring normally and are measured normally. Its *field* is
 * the one control on the board whose card draws no outline at all any more, so the walk finds
 * nothing and `cardShadow` is what the loop reads instead.
 *
 * So this walks up from the focused element to the first ancestor drawing an outline, and reports
 * which element supplied it. **Two hops, not `closest()` over the whole document**: the point of
 * the guard is that the indicator is on or beside the control, and an outline five levels up on a
 * pane wrapper is not an indicator for a button inside it. Two covers field-inside-card without
 * admitting anything a reader would not associate with the control.
 */
async function tabAndMeasure(page: import("@playwright/test").Page): Promise<FocusReport> {
  await page.keyboard.press("Tab");
  return page.evaluate(([contrastSrc]) => {
    const contrast = eval(contrastSrc as string) as (a: string, b: string) => number;
    const focused = document.activeElement as HTMLElement;
    /*
     * "Draws something a person could see", which is *not* `outlineStyle !== "none"`.
     *
     * Tailwind's `outline-none` compiles to `outline: 2px solid transparent` (deliberately - it
     * keeps a ring in forced-colors mode), so a control that has explicitly switched its indicator
     * off still reports a solid 2px outline. `COMPOSER_FIELD` carries exactly that, so a walk that
     * trusted `outlineStyle` alone would stop at the field and never reach the card that is really
     * indicating it. The alpha is the part that distinguishes the two.
     */
    const drawn = (node: HTMLElement): boolean => {
      const s = getComputedStyle(node);
      if (s.outlineStyle === "none" || s.outlineWidth === "0px") return false;
      const alpha = s.outlineColor.startsWith("rgba(")
        ? Number(s.outlineColor.match(/[\d.]+/g)?.[3] ?? 1)
        : 1;
      return alpha > 0;
    };
    let el = focused;
    for (let hop = 0; hop < 2 && !drawn(el) && el.parentElement; hop += 1) {
      el = el.parentElement;
    }
    // Nothing found within reach: report the focused element itself, so the failure names the
    // control the user was on rather than some ancestor.
    if (!drawn(el)) el = focused;
    const style = getComputedStyle(el);
    // The ring is drawn with an offset, so the surface behind it is the page background, which is
    // what `theme/contrast.ts` measured the colour against.
    const background = getComputedStyle(document.body).backgroundColor;
    return {
      // Named after the control the reader is on, not the box that happened to draw the ring, so a
      // failure message points at the thing they were tabbing to.
      tag: focused.tagName.toLowerCase(),
      label: focused.getAttribute("aria-label"),
      indicatedBy: el === focused ? "self" : el.tagName.toLowerCase(),
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      outlineColor: style.outlineColor,
      background,
      contrast: contrast(style.outlineColor, background),
      cardShadow: (focused.closest(".cadre-composer-card") as HTMLElement | null)
        ? getComputedStyle(focused.closest(".cadre-composer-card") as HTMLElement).boxShadow
        : null,
    };
  }, [CONTRAST]);
}

for (const scenario of ["focus-ring-hostile", "focus-ring-hostile-light"] as const) {
  test(`every control draws a visible focus ring under a hostile palette (${scenario})`, async ({ page }) => {
    await gotoScenario(page, scenario);

    // The palette's accent is the colour the ring used to be drawn in, unchecked. Establish that it
    // is *not* usable here, so the assertions below are about a fallback that had to engage.
    const accentContrast = await page.evaluate(([contrastSrc]) => {
      const contrast = eval(contrastSrc as string) as (a: string, b: string) => number;
      const read = (token: string) => getComputedStyle(document.documentElement).getPropertyValue(token).trim();
      // Resolve the palette's accent to rgb() the same way the browser would.
      const probe = document.createElement("div");
      probe.style.color = read("--primary");
      document.body.appendChild(probe);
      const accent = getComputedStyle(probe).color;
      probe.remove();
      return contrast(accent, getComputedStyle(document.body).backgroundColor);
    }, [CONTRAST]);
    expect(accentContrast).toBeLessThan(3);

    /*
     * Eight: three buttons, a text field, a switch, then the composer card's field, paperclip and
     * Send. Everything on the board suppresses the UA ring one way or another, which is the whole
     * reason the board exists.
     *
     * The composer's three are here because its field is indicated by the *card* and carries
     * `outline-none` itself -- an arrangement that shipped once with no indicator at all on a
     * palette whose `--border` sat near `--card`, and this sweep is where that should have failed.
     */
    for (let i = 0; i < 8; i += 1) {
      const report = await tabAndMeasure(page);
      const via = report.indicatedBy === "self" ? "" : ` via <${report.indicatedBy}>`;
      const where = `${report.tag}${report.label ? ` (${report.label})` : ""}${via}`;

      /*
       * The composer's field is held to a weaker bar than everything else here, deliberately, and
       * the gap is recorded rather than papered over.
       *
       * It is indicated by its card, and on 2026-09-02 the card's `--ring` outline was removed by
       * the author's decision: the blue rectangle is the thing the card was built to replace. What
       * focus draws instead is a firmer edge and a bevel, and *neither is an outline*, so the walk
       * above finds nothing and the 3:1 measurement has no colour to measure. Nor would it pass -
       * the edge's state change is 2.45:1 on light and 2.66:1 on dark, and the bevel is 8% of
       * `--foreground`. That is a known WCAG 2.4.13 shortfall; `composer-chrome.ts` carries the
       * reasoning and the shape to reach for if it is reopened.
       *
       * So what survives here is the failure this sweep was actually written for. The composer
       * shipped once with *no* indicator at all, on a palette whose `--border` sat near `--card`,
       * and that is what the shadow check still catches: at rest the card has none, on focus it
       * must have one. A subtle indicator is a decision; no indicator is a bug.
       *
       * The exemption is the *card*, not the tag. A textarea that is not inside one has no bevel
       * to be indicated by and stays on the 3:1 outline bar with everything else, so adding a
       * plain multiline field to a board cannot quietly inherit this allowance.
       */
      if (report.tag === "textarea" && report.cardShadow !== null) {
        expect(report.cardShadow, `${where} focus bevel`).not.toBe("none");
        continue;
      }

      // Either our measured colour at 3:1, or the browser's own ring - never nothing.
      expect(report.outlineStyle, `${where} outline-style`).not.toBe("none");
      expect(report.outlineWidth, `${where} outline-width`).not.toBe("0px");
      if (report.outlineStyle !== "auto") {
        expect(report.contrast, `${where} ring contrast (${report.outlineColor} on ${report.background})`)
          .toBeGreaterThanOrEqual(3);
      }
    }

    await page.screenshot({ path: `screenshots/${scenario}-focused.png` });
  });
}

test("a shipped palette keeps its own accent as the ring", async ({ page }) => {
  await gotoScenario(page, "focus-ring-normal");
  const report = await tabAndMeasure(page);
  expect(report.outlineStyle).toBe("solid");
  expect(report.contrast).toBeGreaterThanOrEqual(3);
  await page.screenshot({ path: "screenshots/focus-ring-normal-focused.png" });
});

/**
 * The permission prompt is rendered *before* the composer, so a user typing had to Shift+Tab
 * backwards to reach a decision nothing announced. It now takes focus, and takes it to the safe
 * option.
 */
test("a permission request takes focus, and takes it to Deny", async ({ page }) => {
  await gotoScenario(page, "permission-prompt");

  const focused = await page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    return { text: el?.textContent ?? null, role: el?.closest("[role]")?.getAttribute("role") ?? null };
  });
  expect(focused.text).toBe("Deny");
  expect(focused.role).toBe("alertdialog");

  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  // Named and described by the text on screen rather than by a duplicated attribute.
  await expect(dialog).toHaveAccessibleName(/permission request/i);
  await expect(dialog).toHaveAccessibleDescription(/Bash/);

  await page.screenshot({ path: "screenshots/permission-prompt-focused.png" });
});

/**
 * The transcript is a log, and its speakers are distinguishable when it is read linearly - by name,
 * not by which side of the column a bubble sits on.
 */
test("the transcript is a log whose turns name their speaker", async ({ page }) => {
  await gotoScenario(page, "multi-human-chat");

  const log = page.getByRole("log");
  await expect(log).toHaveCount(1);
  await expect(log).toHaveAttribute("aria-label", "transcript");

  // Every turn carries a speaker, including the reader's own and the grouped continuations that
  // deliberately draw no visible label.
  const speakers = await page.evaluate(() =>
    [...document.querySelectorAll("[data-turn-speaker]")].map((el) => el.textContent?.trim() ?? ""),
  );
  expect(speakers.length).toBeGreaterThan(1);
  expect(speakers.every((name) => name.length > 0)).toBe(true);
});

/**
 * **No `aria-controls` may name an element that is not in the document.**
 *
 * A dangling reference is worse than none: some screen readers announce a relationship the reader
 * cannot follow, others drop the control's semantics altogether. `aria-expanded` on its own is
 * complete and correct for a *closed* disclosure, so the attribute belongs only on an open one.
 *
 * Page-wide rather than aimed at one component, because the way this arrives is not a typo. Both
 * instances of it here were introduced by a change that stopped *rendering* a disclosure's body when
 * closed — the attribute did not move, its referent did, which is precisely the shape a diff hides.
 * Asserted across every round state so a folded round, an open one and a live one are all covered.
 */
/*
  **One test per scenario, and that is not style.** The round chrome persists a reader's fold choice
  in `localStorage`, and the scenario harness serves every scenario from one origin — so a single test
  that walked the three scenarios in a loop left the first one's clicks applied to the third, which
  arrived with every disclosure already open and nothing left to catch. It passed with the defect
  fully present. Playwright gives each *test* a fresh context, which is the isolation this needs.
*/
for (const scenario of ["session-rounds", "session-rounds-running", "session-round-expanded"]) {
  test(`no disclosure points at a body that is not there (${scenario})`, async ({ page }) => {
    const dangling = async (): Promise<string[]> =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>("[aria-controls]")]
          .flatMap((el) => (el.getAttribute("aria-controls") ?? "").split(/\s+/u).filter(Boolean).map((id) => ({ el, id })))
          .filter(({ id }) => document.getElementById(id) === null)
          .map(({ el, id }) => `${el.tagName}[aria-controls="${id}"] "${(el.textContent ?? "").trim().slice(0, 40)}"`),
      );

    await gotoScenario(page, scenario);
    expect(await dangling(), `${scenario} as it opens`).toEqual([]);

    /*
      And again with every fold opened, so the *open* states are covered rather than only the closed
      ones the defaults happen to produce. Scoped to the transcript's own disclosures: an earlier
      version clicked every `[aria-expanded="false"]` on the page and took the browser down with it,
      because that set includes menus and dialog triggers.

      Rounds before runs before calls, because each layer mounts the next.
    */
    for (const selector of ["[data-round-header] button", "[data-tool-run] > button", "[data-tool-call] > button"]) {
      /*
        Re-queried each time rather than snapshotted with `.all()`. Opening one disclosure re-renders
        the round and detaches the handles taken before it, and `click()` on a detached locator waits
        out the whole test timeout instead of failing — which is what the first attempt did.
      */
      for (let guard = 0; guard < 30; guard += 1) {
        const next = page.locator(`${selector}[aria-expanded='false']`).first();
        if ((await next.count()) === 0) break;
        await next.click({ timeout: 5_000 });
      }
    }
    expect(await dangling(), `${scenario} fully opened`).toEqual([]);
  });
}
