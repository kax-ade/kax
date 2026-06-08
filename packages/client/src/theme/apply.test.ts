import { describe, it, expect } from "vitest";
import { applyTheme } from "./apply.js";

describe("applyTheme", () => {
  it("writes vars, data-mode, and toggles .dark", () => {
    const root = document.createElement("div");
    applyTheme({ "--background": "#123", "--primary": "#abc" }, "dark", root);
    expect(root.style.getPropertyValue("--background")).toBe("#123");
    expect(root.style.getPropertyValue("--primary")).toBe("#abc");
    expect(root.dataset.mode).toBe("dark");
    expect(root.classList.contains("dark")).toBe(true);

    applyTheme({ "--background": "#fff" }, "light", root);
    expect(root.dataset.mode).toBe("light");
    expect(root.classList.contains("dark")).toBe(false);
  });
});
