import { describe, it, expect } from "vitest";
import { eventToCombo } from "./useKeybindings.js";

describe("eventToCombo", () => {
  it("serializes a plain key", () => {
    expect(eventToCombo(new KeyboardEvent("keydown", { key: "ArrowLeft" }))).toBe("ArrowLeft");
  });

  it("prefixes modifiers in a stable order", () => {
    expect(eventToCombo(new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true }))).toBe("Alt+ArrowLeft");
    expect(eventToCombo(new KeyboardEvent("keydown", { key: "]", ctrlKey: true }))).toBe("Ctrl+]");
    expect(
      eventToCombo(new KeyboardEvent("keydown", { key: "K", ctrlKey: true, shiftKey: true })),
    ).toBe("Ctrl+Shift+K");
  });
});
