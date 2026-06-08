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
