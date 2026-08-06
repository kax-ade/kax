import { describe, expect, it } from "vitest";
import { buildThemeColors } from "./theme.js";

describe("buildThemeColors", () => {
  const read = (token: string) =>
    ({ "--background": "#101014", "--foreground": "#e8e8ea", "--muted-foreground": "#8a8a94",
       "--accent": "#2a2a35", "--primary": "#7aa2f7", "--popover": "#16161c",
       "--border": "#2a2a35" })[token] ?? "";

  it("maps CADRE tokens onto VS Code colour ids", () => {
    expect(buildThemeColors(read)).toMatchObject({
      "editor.background": "#101014",
      "editor.foreground": "#e8e8ea",
      "editorLineNumber.foreground": "#8a8a94",
      "editorCursor.foreground": "#7aa2f7",
    });
  });

  it("omits ids whose token resolves empty rather than emitting invalid colours", () => {
    expect(buildThemeColors(() => "")).toEqual({});
  });
});
