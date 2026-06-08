import { describe, it, expect, vi } from "vitest";
import { loadUserThemes, mergeThemes, type ThemeFileReader } from "./load.js";
import type { Theme } from "./schema.js";

const valid = {
  id: "user-one",
  name: "User One",
  fonts: { display: "X", body: "Y", mono: "Z" },
  radius: "0.5rem",
  density: "comfortable",
  light: { bg: "#fff", surface: "#eee", fg: "#111", muted: "#777", border: "#ddd", accent: "#55f", accentFg: "#fff", ok: "#0a0", warn: "#a60", err: "#c00" },
  dark: { bg: "#111", surface: "#222", fg: "#eee", muted: "#999", border: "#333", accent: "#77f", accentFg: "#fff", ok: "#3c8", warn: "#ea4", err: "#e66" },
};

function reader(files: { name: string; contents: string }[]): ThemeFileReader {
  return { listJsonFiles: async () => files };
}

describe("loadUserThemes", () => {
  it("keeps valid themes and skips invalid ones with a warning", async () => {
    const warn = vi.fn();
    const out = await loadUserThemes(
      reader([
        { name: "ok.json", contents: JSON.stringify(valid) },
        { name: "bad-json.json", contents: "{ not json" },
        { name: "bad-shape.json", contents: JSON.stringify({ id: "x" }) },
      ]),
      warn,
    );
    expect(out.map((t) => t.id)).toEqual(["user-one"]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("returns [] when the reader throws (non-Tauri/browser)", async () => {
    const out = await loadUserThemes({ listJsonFiles: async () => { throw new Error("no fs"); } });
    expect(out).toEqual([]);
  });
});

describe("mergeThemes", () => {
  it("lets built-ins win id collisions", () => {
    const builtin = { ...(valid as Theme), id: "dup", name: "Built" };
    const user = { ...(valid as Theme), id: "dup", name: "User" };
    const merged = mergeThemes([builtin], [user, { ...(valid as Theme), id: "fresh" }]);
    expect(merged.map((t) => t.id)).toEqual(["dup", "fresh"]);
    expect(merged.find((t) => t.id === "dup")?.name).toBe("Built");
  });
});
