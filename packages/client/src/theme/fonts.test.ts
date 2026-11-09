import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import { resolveFonts, DEFAULT_FONTS, AVAILABLE_FONTS } from "./fonts.js";

describe("resolveFonts", () => {
  it("emits the three font vars from a selection", () => {
    const v = resolveFonts({ display: "Fraunces", body: "Figtree", mono: "JetBrains Mono" });
    expect(v["--font-display"]).toBe("Fraunces");
    expect(v["--font-body"]).toBe("Figtree");
    expect(v["--font-mono"]).toBe("JetBrains Mono");
  });
});

describe("DEFAULT_FONTS", () => {
  it("are all present in AVAILABLE_FONTS", () => {
    expect(AVAILABLE_FONTS.display).toContain(DEFAULT_FONTS.display);
    expect(AVAILABLE_FONTS.body).toContain(DEFAULT_FONTS.body);
    expect(AVAILABLE_FONTS.mono).toContain(DEFAULT_FONTS.mono);
  });
});

describe("AVAILABLE_FONTS bundling", () => {
  // Guard against drift: every selectable family must be self-hosted in src/fonts.ts,
  // otherwise selecting it silently falls back to a system font at runtime.
  it("every family has a matching @fontsource import", () => {
    const fontsLoader = readFileSync(resolve(process.cwd(), "src/fonts.ts"), "utf8");
    const families = [...new Set([...AVAILABLE_FONTS.display, ...AVAILABLE_FONTS.body, ...AVAILABLE_FONTS.mono])];
    for (const family of families) {
      const slug = family.toLowerCase().replace(/ /g, "-"); // "Hanken Grotesk" -> "hanken-grotesk"
      // A family is either imported from its @fontsource package or declared by a stylesheet of our own
      // under `src/fonts/`, which must then name the family exactly as the picker does.
      const local = resolve(process.cwd(), `src/fonts/${slug}.css`);
      if (fontsLoader.includes(`./fonts/${slug}.css`)) {
        expect(readFileSync(local, "utf8"), `src/fonts/${slug}.css does not declare "${family}"`).toContain(`font-family: "${family}";`);
      } else {
        expect(fontsLoader, `missing @fontsource import for "${family}"`).toContain(`@fontsource/${slug}/`);
      }
    }
  });
});
