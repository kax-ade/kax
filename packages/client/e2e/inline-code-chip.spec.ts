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

  test(`a fenced block is a filled, legible block that scrolls inside itself (${mode})`, async ({ page }) => {
    await gotoScenario(page, id);
    // The scenario is only ready once its fences have tokenized under the applied workbench theme
    // (`WorkbenchThemed`); retried anyway, because the theme's token stylesheet lands a frame later.
    await expect(async () => {
      const { fences, transcript } = await page.evaluate(() => {
        const surfaceOf = (el: Element | null): string => {
          for (let node = el; node; node = node.parentElement) {
            const bg = getComputedStyle(node).backgroundColor;
            if (bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") return bg;
          }
          return getComputedStyle(document.body).backgroundColor;
        };
        const pres: Array<[string, HTMLElement | null]> = [
          ["agent, tokenized", document.querySelector<HTMLElement>("[data-turn='assistant'] pre[data-markdown-fence-language='ts']")],
          ["agent, one long line", [...document.querySelectorAll<HTMLElement>("[data-turn='assistant'] pre")].at(-1) ?? null],
        ["agent, inside a list item", document.querySelector<HTMLElement>("[data-turn='assistant'] li pre")],
          ["user bubble, untokenized long line", document.querySelector<HTMLElement>(".bg-primary pre")],
        ];
        const view = document.querySelector<HTMLElement>("[data-transcript-viewport]")!;
        return {
          transcript: { scroll: view.scrollWidth, client: view.clientWidth, page: document.documentElement.scrollWidth - document.documentElement.clientWidth },
          fences: pres.map(([where, pre]) => {
            if (!pre) throw new Error(`no fence for ${where}`);
            const style = getComputedStyle(pre);
            const code = getComputedStyle(pre.querySelector("code")!);
            const holder = pre.parentElement!.getBoundingClientRect();
          const turn = (pre.closest("[data-turn='assistant']") ?? pre.closest(".bg-primary"))!.getBoundingClientRect();
            return {
              where,
              background: style.backgroundColor,
              color: style.color,
              // The toolbar and pre share a filled wrapper; compare with the surrounding prose.
              surface: surfaceOf(pre.parentElement!.parentElement),
              whiteSpace: style.whiteSpace,
              overflowX: style.overflowX,
              scrolls: pre.scrollWidth > pre.clientWidth,
              fits: pre.getBoundingClientRect().right <= Math.min(holder.right, turn.right) + 1,
            tabIndex: pre.getAttribute("tabindex"),
              code: { background: code.backgroundColor, paddingLeft: code.paddingLeft, ring: code.boxShadow },
              tokens: [...pre.querySelectorAll("code span")].map((span) => getComputedStyle(span).color),
            };
          }),
        };
      });
      for (const fence of fences) {
        const label = `${mode} / ${fence.where}`;
        // A visible block: filled, and not with the colour of whatever it sits on.
        expect(fence.background, label).not.toBe("rgba(0, 0, 0, 0)");
        expect(fence.background, label).not.toBe(fence.surface);
        expect(contrast(fence.color, fence.background, fence.surface), label).toBeGreaterThanOrEqual(4.5);
        // Highlighting survived - the `ts` fence has more than one colour in it - and every token is
      // legible on the new fill, not only the block's own ink.
      if (fence.where === "agent, tokenized") expect(new Set(fence.tokens).size, `${label} token colours`).toBeGreaterThan(1);
        for (const token of new Set(fence.tokens)) {
          expect(contrast(token, fence.background, fence.surface), `${label} token ${token}`).toBeGreaterThanOrEqual(4.5);
        }
        // The inline chip's recipe - fill, padding, the bubble's ring - stays off a fence's `<code>`.
        expect(fence.code, label).toEqual({ background: "rgba(0, 0, 0, 0)", paddingLeft: "0px", ring: "none" });
        // Lines are never wrapped; a long one scrolls inside the block, which stays in its turn.
        expect(fence.whiteSpace, label).toBe("pre");
        expect(fence.overflowX, label).toBe("auto");
        expect(fence.fits, label).toBe(true);
        if (fence.where === "agent, tokenized") {
        // A fence that fits is not a tab stop.
        expect(fence.tabIndex, label).toBeNull();
      } else {
        expect(fence.scrolls, label).toBe(true);
        // One that scrolls has to be reachable from the keyboard.
        expect(fence.tabIndex, label).toBe("0");
      }
      }
      // ...and never the transcript or the page.
      expect(transcript.scroll, "transcript scrolls sideways").toBeLessThanOrEqual(transcript.client + 1);
      expect(transcript.page, "page scrolls sideways").toBeLessThanOrEqual(0);
    }).toPass({ timeout: 10_000 });
  });

  test(`a long chat fence scrolls from the keyboard, not the transcript (${mode})`, async ({ page }) => {
    await gotoScenario(page, id);
    const fence = page.locator("[data-turn='assistant'] > [data-markdown] pre").last();
    await expect(fence).toHaveAttribute("tabindex", "0");
    // Tab passes each Copy action, then reaches the overflowing fence. The fitting `ts` fence
    // adds no tab stop of its own.
    await page.locator("[data-turn='assistant'] blockquote").click();
    await page.keyboard.press("Tab");
    await expect(page.locator("[data-turn='assistant'] pre[data-markdown-fence-language='ts']").locator("..").getByRole("button", { name: "Copy code", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(fence.locator("..").getByRole("button", { name: "Copy code", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(fence).toBeFocused();
    // The app's own slim ring, rather than the browser's default `auto` outline,
    // which would pass a "not none" check with the class removed.
    expect(await fence.evaluate((el) => {
      const style = getComputedStyle(el);
      return { style: style.outlineStyle, width: style.outlineWidth, offset: style.outlineOffset };
    })).toEqual({ style: "solid", width: "1px", offset: "1px" });
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("End");
    await expect.poll(() => fence.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    const view = page.locator("[data-transcript-viewport]");
    expect(await view.evaluate((el) => el.scrollLeft)).toBe(0);
  });

  test(`a fence gains and loses its tab stop as it starts and stops overflowing (${mode})`, async ({ page }) => {
    await gotoScenario(page, id);
    const fence = page.locator("[data-turn='assistant'] pre[data-markdown-fence-language='ts']");
    await expect(fence).not.toHaveAttribute("tabindex", /.*/);
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 360, height: size.height });
    await expect(fence).toHaveAttribute("tabindex", "0");
    await page.setViewportSize(size);
    await expect(fence).not.toHaveAttribute("tabindex", /.*/);
  });
}
