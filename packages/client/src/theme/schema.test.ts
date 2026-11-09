import { describe, it, expect } from "vitest";
import { ThemeSchema, decodeTheme, safeDecodeTheme } from "./schema.js";

const VALID = {
  id: "test-theme",
  name: "Test Theme",
  radius: "0.5rem",
  density: "comfortable",
  light: { bg: "#fff", surface: "#eee", fg: "#111", muted: "#777", border: "#ddd", accent: "#55f", accentFg: "#fff", ok: "#0a0", warn: "#a60", err: "#c00" },
  dark: { bg: "#111", surface: "#222", fg: "#eee", muted: "#999", border: "#333", accent: "#77f", accentFg: "#fff", ok: "#3c8", warn: "#ea4", err: "#e66" },
};

describe("ThemeSchema", () => {
  it("round-trips a valid theme", () => {
    expect(ThemeSchema.parse(VALID)).toEqual(VALID);
    expect(decodeTheme(VALID)).toEqual(VALID);
  });

  it("rejects a bad id", () => {
    expect(safeDecodeTheme({ ...VALID, id: "Bad ID!" }).success).toBe(false);
  });

  it("rejects an invalid density", () => {
    expect(safeDecodeTheme({ ...VALID, density: "huge" }).success).toBe(false);
  });

  it("rejects a palette missing a key", () => {
    const { accent, ...rest } = VALID.light;
    expect(safeDecodeTheme({ ...VALID, light: rest }).success).toBe(false);
  });

  it("accepts optional recommended fonts and a surface block, and round-trips them", () => {
    const themed = {
      ...VALID,
      fonts: { display: "Space Grotesk", body: "Space Grotesk", mono: "Space Mono" },
      surface: { borderWidth: "2px", popShadow: "4px" },
    };
    expect(ThemeSchema.parse(themed)).toEqual(themed);
    // Either block may name only some of its fields.
    expect(safeDecodeTheme({ ...VALID, fonts: { mono: "Space Mono" } }).success).toBe(true);
    expect(safeDecodeTheme({ ...VALID, surface: { popShadow: "3px" } }).success).toBe(true);
  });

  it("rejects an empty font family, and any surface length that is not plain px or rem", () => {
    expect(safeDecodeTheme({ ...VALID, fonts: { body: "" } }).success).toBe(false);
    // These two are interpolated into a `box-shadow`, so the schema is the boundary that keeps a
    // CSS expression out of the token -- `radius` above stays permissive for existing user files.
    for (const borderWidth of ["", "2", "2em", "calc(1px + 1px)", "var(--x)", "-2px"]) {
      expect(safeDecodeTheme({ ...VALID, surface: { borderWidth } }).success, borderWidth).toBe(false);
    }
    expect(safeDecodeTheme({ ...VALID, surface: { popShadow: "4px 4px 0 0 red" } }).success).toBe(false);
    expect(safeDecodeTheme({ ...VALID, surface: { borderWidth: "0.125rem", popShadow: "4px" } }).success).toBe(true);
  });

  it("accepts the optional palette roles and font weights, holding weights to CSS's 100-900", () => {
    const palette = { ...VALID.light, input: "#888", accentInk: "#06c", wash: "#0af" };
    expect(decodeTheme({ ...VALID, light: palette, weights: { normal: 250, bold: 450 } }).light.accentInk).toBe("#06c");
    for (const normal of [50, 1000, 250.5]) {
      expect(safeDecodeTheme({ ...VALID, weights: { normal } }).success, String(normal)).toBe(false);
    }
  });
});
