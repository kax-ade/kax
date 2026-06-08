import { describe, it, expect } from "vitest";
import { ThemeSchema, decodeTheme, safeDecodeTheme } from "./schema.js";

const VALID = {
  id: "test-theme",
  name: "Test Theme",
  fonts: { display: "Fraunces", body: "Hanken Grotesk", mono: "JetBrains Mono" },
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
});
