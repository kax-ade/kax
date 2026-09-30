/**
 * The design-token contract a frame is handed.
 *
 * Two things are worth testing here that a type cannot: that the table this module reads is a
 * subset of what `styles.css` actually declares (a name typo would ship a token that is silently
 * always absent, which is worse than one that is missing), and that a token the document does not
 * carry is omitted rather than sent as an empty string.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PLUGIN_FRAME_TOKEN_NAMES, readPluginFrameTokens } from "./pluginTokens.js";

/** `styles.css`'s `:root` block, as the set of custom properties it declares. */
function declaredTokens(): Set<string> {
  // `/src/styles.css`, from the package root vitest runs in -- the convention `design-tokens.test.ts` uses.
  const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");
  const root = /:root\s*\{([\s\S]*?)\n\s*\}/.exec(css);
  expect(root, ":root block found").not.toBeNull();
  const names = new Set<string>();
  for (const match of root![1]!.matchAll(/(--[a-z0-9-]+)\s*:/g)) names.add(match[1]!);
  return names;
}

/** A stand-in for `getComputedStyle` over a fixed map. */
function reader(values: Readonly<Record<string, string>>): (element: Element) => CSSStyleDeclaration {
  return () => ({
    getPropertyValue(name: string) {
      return values[name] ?? "";
    },
  }) as unknown as CSSStyleDeclaration;
}

/** An element stand-in: the reader only asks for its class list. */
function root(dark = false): HTMLElement {
  return { classList: { contains: (name: string) => dark && name === "dark" } } as unknown as HTMLElement;
}

describe("plugin frame tokens", () => {
  it("reads only tokens styles.css declares", () => {
    const declared = declaredTokens();
    const read = [
      ...PLUGIN_FRAME_TOKEN_NAMES.colors.map((name) => `--${name}`),
      ...PLUGIN_FRAME_TOKEN_NAMES.shape.map((name) => `--${name}`),
      ...PLUGIN_FRAME_TOKEN_NAMES.fonts.map((name) => `--${name}`),
    ];
    // `--ring-style` is the one value that is not in `:root`: it is written by `theme/apply.ts`
    // only, and read here through the `var(--ring-style, solid)` fallback every ring rule uses.
    expect(read.filter((name) => !declared.has(name))).toEqual([]);
    expect(declared.has("--ring-style")).toBe(false);
  });

  it("carries the values the document has, and omits the ones it does not", () => {
    const tokens = readPluginFrameTokens(
      root(),
      reader({ "--background": "#ffffff", "--radius": "0.5rem", "--font-body": "Inter", "--ring-style": "solid" }),
    );
    expect(tokens).toBeDefined();
    expect(tokens!.mode).toBe("light");
    expect(tokens!.colors).toEqual({ background: "#ffffff" });
    expect(tokens!.shape).toEqual({ radius: "0.5rem" });
    expect(tokens!.fonts).toEqual({ "font-body": "Inter" });
    expect(tokens!.ringStyle).toBe("solid");
    // Unset rather than empty: a frame can tell "not provided" from "deliberately blank", which is
    // the difference between using its own fallback and painting nothing.
    expect(tokens!.colors).not.toHaveProperty("foreground");
  });

  it("trims, and treats whitespace-only as unset", () => {
    // `getPropertyValue` returns the authored text with its leading space: `"#fff"`, not `" #fff"`.
    const tokens = readPluginFrameTokens(root(), reader({ "--background": "  #fff  ", "--border": "   " }));
    expect(tokens!.colors).toEqual({ background: "#fff" });
  });

  it("reports the mode the tokens were resolved for", () => {
    expect(readPluginFrameTokens(root(true), reader({}))!.mode).toBe("dark");
  });

  it("carries the whole documented type scale, which is not a custom property at all", () => {
    const tokens = readPluginFrameTokens(root(), reader({}));
    expect(Object.keys(tokens!.type)).toEqual(["2xs", "xs", "sm", "base", "lg"]);
    expect(tokens!.type["2xs"]).toEqual({ size: "0.6875rem", lineHeight: "1rem" });
  });

  it("is absent rather than empty when there is nothing to read", () => {
    // The headless path: a frame reader with no document must not manufacture a palette.
    vi.stubGlobal("getComputedStyle", undefined);
    try {
      expect(readPluginFrameTokens(undefined, undefined)).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
