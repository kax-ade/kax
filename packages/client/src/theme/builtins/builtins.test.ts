import { describe, it, expect } from "vitest";
import { BUILTIN_THEMES } from "./index.js";
import { ThemeSchema } from "../schema.js";
import { resolveTheme } from "../resolve.js";

describe("BUILTIN_THEMES", () => {
  it("contains the three directions with unique ids", () => {
    const ids = BUILTIN_THEMES.map((t) => t.id);
    expect(ids).toEqual(["quiet-editorial", "technical-precision", "warm-refined"]);
    expect(new Set(ids).size).toBe(3);
  });

  it("all validate against ThemeSchema", () => {
    for (const t of BUILTIN_THEMES) expect(ThemeSchema.safeParse(t).success).toBe(true);
  });

  it("all resolve in both modes without throwing", () => {
    for (const t of BUILTIN_THEMES) {
      expect(resolveTheme(t, "light")["--background"]).toBeTruthy();
      expect(resolveTheme(t, "dark")["--background"]).toBeTruthy();
    }
  });
});
