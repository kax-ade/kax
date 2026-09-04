import { describe, it, expect, beforeEach } from "vitest";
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

  /*
    The half of theming the cascade cannot reach. Nothing in the app paints a form control's
    internals, a caret or a scrollbar outside `.scrollbar-monaco` - the user agent does, and
    `color-scheme` is the only thing it reads. The defect that raised this was a dark palette
    opening a white option list on every one of the app's native selects; those are all
    `ui/select.tsx` now, and the property still covers the radios, carets and scrollbars.

    Pinned against `mode` rather than against the OS preference on purpose: `bootstrap.ts` has
    already folded `prefers-color-scheme` in via `effectiveMode`, so someone who pins "light" on a
    dark OS must get light native chrome too.
  */
  it("sets color-scheme from the resolved mode, both ways", () => {
    const root = document.createElement("div");

    applyTheme({ "--background": "#0e0e12" }, "dark", root);
    expect(root.style.colorScheme).toBe("dark");

    applyTheme({ "--background": "#ffffff" }, "light", root);
    expect(root.style.colorScheme).toBe("light");
  });

  describe("theme-color", () => {
    beforeEach(() => {
      for (const stale of document.head.querySelectorAll('meta[name="theme-color"]')) stale.remove();
    });

    /* Created rather than required in `index.html`, so a bare `applyTheme` with no shell around it
       appends one element instead of throwing on a null selector. */
    it("appends the meta when the document has none", () => {
      applyTheme({ "--background": "#0e0e12" }, "dark", document.createElement("div"));
      const meta = document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      expect(meta?.content).toBe("#0e0e12");
    });

    /* One tag across a theme switch, not one per switch: `bootstrap.ts` calls this on every store
       update that changes the key, and a head accumulating meta tags would leave the browser
       reading the first one. */
    it("updates the existing meta rather than adding a second", () => {
      const root = document.createElement("div");
      applyTheme({ "--background": "#ffffff" }, "light", root);
      applyTheme({ "--background": "#0e0e12" }, "dark", root);

      const metas = document.head.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
      expect(metas.length).toBe(1);
      expect(metas[0]?.content).toBe("#0e0e12");
    });

    /* A theme that resolves no background leaves the shell's own value alone rather than writing
       `undefined` into the tag. */
    it("leaves the meta untouched when no background is resolved", () => {
      applyTheme({ "--background": "#ffffff" }, "light", document.createElement("div"));
      applyTheme({ "--primary": "#abc" }, "dark", document.createElement("div"));

      const meta = document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      expect(meta?.content).toBe("#ffffff");
    });
  });

  it("mirrors --surface-style to data-surface, and reads flat when a theme does not say", () => {
    const root = document.createElement("div");
    applyTheme({ "--surface-style": "pop" }, "light", root);
    expect(root.dataset.surface).toBe("pop");
    // Back to a theme with no surface block: the attribute must not stick, or the pop shadow would.
    applyTheme({ "--background": "#fff" }, "light", root);
    expect(root.dataset.surface).toBe("flat");
  });
});
