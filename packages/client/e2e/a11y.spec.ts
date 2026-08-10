import { expect, test } from "@playwright/test";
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
  outlineStyle: string;
  outlineWidth: string;
  outlineColor: string;
  background: string;
  contrast: number;
}

/** Tab to the next control and measure the ring it draws against the surface behind it. */
async function tabAndMeasure(page: import("@playwright/test").Page): Promise<FocusReport> {
  await page.keyboard.press("Tab");
  return page.evaluate(([contrastSrc]) => {
    const contrast = eval(contrastSrc as string) as (a: string, b: string) => number;
    const el = document.activeElement as HTMLElement;
    const style = getComputedStyle(el);
    // The ring is drawn with an offset, so the surface behind it is the page background, which is
    // what `theme/contrast.ts` measured the colour against.
    const background = getComputedStyle(document.body).backgroundColor;
    return {
      tag: el.tagName.toLowerCase(),
      label: el.getAttribute("aria-label"),
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      outlineColor: style.outlineColor,
      background,
      contrast: contrast(style.outlineColor, background),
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

    // Three buttons, a text field and a switch: everything that suppressed the UA ring.
    for (let i = 0; i < 5; i += 1) {
      const report = await tabAndMeasure(page);
      const where = `${report.tag}${report.label ? ` (${report.label})` : ""}`;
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
