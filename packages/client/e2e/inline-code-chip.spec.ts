import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";
import type { Page } from "@playwright/test";

/**
 * **Inline `code` in a chat turn is a subtle chip on the text's own baseline** (#1025).
 *
 * The compact renderer painted the chip with `bg-background` - the page's own colour. On an agent
 * turn, which sits on the page, that made the chip invisible; inside the reader's `bg-primary`
 * bubble it was a solid white box in every light theme (and a black one in dark), which is the
 * "ugly white background" the owner reported. prose also set it `font-weight: 600`.
 *
 * Measured in a real browser rather than jsdom, which reports every box as 0x0. The baseline is
 * read directly: a zero-height `inline-block` sits with its bottom edge on the baseline of the
 * inline box it is placed in, so one probe inside the chip and one beside it must agree.
 */

type Probe = {
  where: string;
  background: string;
  ring: string;
  chipColor: string;
  surface: string;
  verticalAlign: string;
  fontWeight: string;
  parentWeight: string;
  ratio: number;
  baselineDelta: number;
  lineJump: number;
};

async function probeChips(page: Page): Promise<Probe[]> {
  return page.evaluate(() => {
    /** The first opaque background at or above `el`. */
    const surfaceOf = (el: Element | null): string => {
      for (let node = el; node; node = node.parentElement) {
        const bg = getComputedStyle(node).backgroundColor;
        if (bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") return bg;
      }
      return getComputedStyle(document.body).backgroundColor;
    };
    const probe = () => {
      const span = document.createElement("span");
      span.style.cssText = "display:inline-block;width:0;height:0;";
      return span;
    };
    const contexts: Array<[string, string]> = [
      ["assistant prose", "[data-turn='assistant'] p > code"],
      ["heading", "[data-turn='assistant'] :is(h3, h4, h5, h6) code"],
      ["list item", "[data-turn='assistant'] li code"],
      ["link", "[data-turn='assistant'] a code"],
      ["table cell", "[data-turn='assistant'] td code"],
      ["blockquote", "[data-turn='assistant'] blockquote code"],
      ["user bubble", ".bg-primary [data-markdown] code"],
    ];
    return contexts.map(([where, selector]) => {
      const code = document.querySelector<HTMLElement>(selector);
      if (!code) throw new Error(`no inline code for ${where} (${selector})`);
      const parent = code.parentElement!;
      const style = getComputedStyle(code);
      const inside = probe();
      const beside = probe();
      code.prepend(inside);
      parent.insertBefore(beside, code);
      const baselineDelta = inside.getBoundingClientRect().bottom - beside.getBoundingClientRect().bottom;
      inside.remove();
      beside.remove();
      // A line box that contains a chip must be no taller than one that does not. Held to one line
      // (so a narrower proportional stand-in cannot change the wrapping) and with *every* chip in
      // the block swapped for plain text, so a second chip cannot keep the taller line alive.
      const block = code.closest<HTMLElement>("p, li, h3, h4, h5, h6, td, blockquote")!;
      const wrap = block.style.whiteSpace;
      block.style.whiteSpace = "nowrap";
      const withChip = block.getBoundingClientRect().height;
      const swapped = [...block.querySelectorAll("code")].map((chip) => {
        const stand = document.createElement("span");
        stand.textContent = chip.textContent;
        chip.replaceWith(stand);
        return [chip, stand] as const;
      });
      const without = block.getBoundingClientRect().height;
      for (const [chip, stand] of swapped) stand.replaceWith(chip);
      block.style.whiteSpace = wrap;
      return {
        where,
        background: style.backgroundColor,
        ring: style.boxShadow,
        chipColor: style.color,
        surface: surfaceOf(code.parentElement),
        verticalAlign: style.verticalAlign,
        fontWeight: style.fontWeight,
        parentWeight: getComputedStyle(parent).fontWeight,
        ratio: Number.parseFloat(style.fontSize) / Number.parseFloat(getComputedStyle(parent).fontSize),
        baselineDelta,
        lineJump: withChip - without,
      };
    });
  });
}

/** WCAG contrast of two `rgb()`/`rgba()` strings, compositing `fg` over `bg` over `under`. */
function contrast(fg: string, bg: string, under: string): number {
  const parse = (value: string) => {
    // Chrome reports an alpha-modified token as `color(srgb r g b / a)`, channels in 0..1.
    const scale = value.startsWith("color(srgb") ? 255 : 1;
    const parts = value.replace(/^color\(srgb/, "").match(/[\d.]+/g)!.map(Number);
    return { r: parts[0]! * scale, g: parts[1]! * scale, b: parts[2]! * scale, a: parts[3] ?? 1 };
  };
  const over = (top: ReturnType<typeof parse>, base: ReturnType<typeof parse>) => ({
    r: top.r * top.a + base.r * (1 - top.a),
    g: top.g * top.a + base.g * (1 - top.a),
    b: top.b * top.a + base.b * (1 - top.a),
    a: 1,
  });
  const luminance = ({ r, g, b }: { r: number; g: number; b: number }) => {
    const channel = (c: number) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  const back = over(parse(bg), parse(under));
  const ink = over(parse(fg), back);
  const [hi, lo] = [luminance(ink), luminance(back)].sort((a, b) => b - a) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

for (const [id, mode] of [["chat-inline-code", "light"], ["chat-inline-code-dark", "dark"]] as const) {
  test(`inline code is a visible, baseline-aligned, relative-size chip (${mode})`, async ({ page }) => {
    await gotoScenario(page, id);
    const probes = await probeChips(page);
    for (const chip of probes) {
      const label = `${mode} / ${chip.where}`;
      // Never the solid white box the owner saw.
      expect(chip.background, label).not.toBe("rgb(255, 255, 255)");
      if (chip.where === "user bubble") {
        // On `--primary` a fill cannot keep the text AA (see `INLINE_CODE`), so the chip there is
        // a transparent box with an inset hairline of the bubble's ink.
        expect(chip.background, label).toBe("rgba(0, 0, 0, 0)");
        expect(chip.ring, label).toContain("inset");
      } else {
        // A chip at all: filled, and not with the colour of the surface it sits on.
        expect(chip.background, label).not.toBe("rgba(0, 0, 0, 0)");
        expect(chip.background, label).not.toBe(chip.surface);
      }
      expect(chip.verticalAlign, label).toBe("baseline");
      expect(chip.baselineDelta, label).toBeCloseTo(0, 0);
      expect(chip.lineJump, label).toBeLessThanOrEqual(0.5);
      expect(chip.ratio, label).toBeGreaterThan(0.85);
      expect(chip.ratio, label).toBeLessThan(0.95);
      // prose makes code 600; the chip follows its context instead (bold in a heading, not in prose).
      expect(chip.fontWeight, label).toBe(chip.parentWeight);
      expect(contrast(chip.chipColor, chip.background, chip.surface), label).toBeGreaterThanOrEqual(4.5);
    }
  });

  test(`a fenced block keeps its own un-chipped code (${mode})`, async ({ page }) => {
    await gotoScenario(page, id);
    // The agent's fence (tokenized) and the reader's (no language, so never tokenized - its
    // `<code>` keeps the inline recipe's classes and only the `pre` overrides and the bubble rule's
    // `:not(pre)` keep the chip off it).
    const fences = await page.evaluate(() =>
      ["[data-turn='assistant'] pre > code", ".bg-primary pre > code"].map((selector) => {
        const code = document.querySelector(selector);
        if (!code) return { selector, missing: true };
        const style = getComputedStyle(code);
        return { selector, background: style.backgroundColor, paddingLeft: style.paddingLeft, ring: style.boxShadow };
      }),
    );
    for (const fence of fences) {
      expect(fence, fence.selector).toEqual({
        selector: fence.selector,
        background: "rgba(0, 0, 0, 0)",
        paddingLeft: "0px",
        ring: "none",
      });
    }
  });
}
